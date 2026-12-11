/**
 * Activity imported from other coding agents' session logs (Claude Code and
 * OpenAI Codex CLI), so the `/usage` heatmap covers every agent on the machine.
 *
 * Kept in tables of its own (`external_activity`, `external_files`) — never in
 * `messages` — and aggregated only by the daily heatmap. Logs are append-only
 * JSONL read incrementally: each file resumes from its stored byte offset, a
 * shrunken file restarts from 0, and a partial trailing line waits for the
 * next sync. Rows dedup globally by key because both tools copy history into
 * new files on resume/fork.
 */
import type { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model, Usage } from "@oh-my-pi/pi-ai";
import { getBundledModelReferenceIndex, resolveModelReference } from "@oh-my-pi/pi-catalog/identity";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { initDb } from "./db";
import type { DailyActivityPoint } from "./shared-types";

interface ExternalRow {
	timestamp: number;
	cost: number;
	totalTokens: number;
}

/** Per-file parser memory carried across incremental tails. */
interface ParserState {
	/** Codex: model of the latest `turn_context`. */
	model?: string;
	/** Codex: `total_token_usage.total_tokens` of the last counted `token_count`. */
	lastTotal?: number;
}

type ParseLines = (lines: string[], state: ParserState, rows: Map<string, ExternalRow>) => void;

interface Source {
	/** Directories scanned recursively for `*.jsonl`. */
	roots: string[];
	parse: ParseLines;
}

interface StoredFile {
	offset: number;
	size: number;
	mtime: number;
	parser_state: string;
}

export function ensureExternalActivitySchema(database: Database): void {
	database.run(`
		CREATE TABLE IF NOT EXISTS external_activity (
			key TEXT PRIMARY KEY,
			timestamp INTEGER NOT NULL,
			cost REAL NOT NULL,
			total_tokens INTEGER NOT NULL
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_external_activity_timestamp ON external_activity(timestamp);
		CREATE TABLE IF NOT EXISTS external_files (
			path TEXT PRIMARY KEY,
			offset INTEGER NOT NULL,
			size INTEGER NOT NULL,
			mtime REAL NOT NULL,
			parser_state TEXT NOT NULL
		) WITHOUT ROWID;
	`);
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

const modelCache = new Map<string, Model | undefined>();

/** API-equivalent USD for `usage` on the catalog model `modelId` names; 0 for unknown models. */
function priceUsage(modelId: string | undefined, usage: Usage, timestamp: number): number {
	if (!modelId) return 0;
	if (!modelCache.has(modelId))
		modelCache.set(modelId, resolveModelReference(modelId, getBundledModelReferenceIndex()));
	const model = modelCache.get(modelId);
	return model ? calculateCost(model, usage, timestamp).total : 0;
}

function makeUsage(input: number, output: number, cacheRead: number, cacheWrite: number, totalTokens: number): Usage {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

interface ClaudeLine {
	type?: string;
	timestamp?: string;
	requestId?: string;
	message?: {
		id?: string;
		model?: string;
		usage?: {
			input_tokens?: number;
			output_tokens?: number;
			cache_creation_input_tokens?: number;
			cache_read_input_tokens?: number;
			cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
		};
	};
}

const parseClaudeLines: ParseLines = (lines, _state, rows) => {
	for (const line of lines) {
		// Escaped text inside tool output never contains an unescaped `"usage"`.
		if (!line.includes('"usage"')) continue;
		let entry: ClaudeLine;
		try {
			entry = JSON.parse(line) as ClaudeLine;
		} catch {
			continue;
		}
		const message = entry.message;
		const raw = message?.usage;
		if (entry.type !== "assistant" || !raw || !message.id || message.model === "<synthetic>") continue;
		const timestamp = Date.parse(entry.timestamp ?? "");
		if (!Number.isFinite(timestamp)) continue;
		const input = num(raw.input_tokens);
		const output = num(raw.output_tokens);
		const cacheRead = num(raw.cache_read_input_tokens);
		const cacheWrite = num(raw.cache_creation_input_tokens);
		const totalTokens = input + output + cacheRead + cacheWrite;
		if (totalTokens === 0) continue;
		// One line per content block repeats the message; the last carries the final output count.
		const key = `cc:${message.id}:${entry.requestId ?? ""}`;
		if ((rows.get(key)?.totalTokens ?? 0) >= totalTokens) continue;
		const usage = makeUsage(input, output, cacheRead, cacheWrite, totalTokens);
		if (raw.cache_creation) {
			usage.cttl = {
				ephemeral5m: num(raw.cache_creation.ephemeral_5m_input_tokens),
				ephemeral1h: num(raw.cache_creation.ephemeral_1h_input_tokens),
			};
		}
		rows.set(key, { timestamp, totalTokens, cost: priceUsage(message.model, usage, timestamp) });
	}
};

interface CodexTokenUsage {
	input_tokens?: number;
	cached_input_tokens?: number;
	output_tokens?: number;
	total_tokens?: number;
}

interface CodexLine {
	type?: string;
	timestamp?: string;
	payload?: {
		type?: string;
		model?: string;
		info?: { total_token_usage?: CodexTokenUsage; last_token_usage?: CodexTokenUsage } | null;
	};
}

const parseCodexLines: ParseLines = (lines, state, rows) => {
	for (const line of lines) {
		if (!line.includes('"token_count"') && !line.includes('"turn_context"')) continue;
		let entry: CodexLine;
		try {
			entry = JSON.parse(line) as CodexLine;
		} catch {
			continue;
		}
		const payload = entry.payload;
		if (entry.type === "turn_context") {
			if (payload?.model) state.model = payload.model;
			continue;
		}
		if (entry.type !== "event_msg" || payload?.type !== "token_count") continue;
		const total = payload.info?.total_token_usage?.total_tokens;
		const last = payload.info?.last_token_usage;
		// Repeated events carry unchanged totals.
		if (typeof total !== "number" || !last || total === state.lastTotal) continue;
		state.lastTotal = total;
		const timestamp = Date.parse(entry.timestamp ?? "");
		if (!Number.isFinite(timestamp)) continue;
		// `cached_input_tokens` is a subset of `input_tokens`; `output_tokens` already includes reasoning.
		const cacheRead = num(last.cached_input_tokens);
		const input = Math.max(0, num(last.input_tokens) - cacheRead);
		const output = num(last.output_tokens);
		const totalTokens = num(last.total_tokens) || input + output + cacheRead;
		if (totalTokens === 0) continue;
		const usage = makeUsage(input, output, cacheRead, 0, totalTokens);
		// Forked sessions replay earlier events with the same timestamp and total, so they collapse onto one key.
		rows.set(`cx:${entry.timestamp}:${total}`, {
			timestamp,
			totalTokens,
			cost: priceUsage(state.model, usage, timestamp),
		});
	}
};

function sources(): Source[] {
	const claudeDir = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
	const codexDir = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
	return [
		{ roots: [path.join(claudeDir, "projects")], parse: parseClaudeLines },
		{
			roots: [path.join(codexDir, "sessions"), path.join(codexDir, "archived_sessions")],
			parse: parseCodexLines,
		},
	];
}

async function listJsonl(root: string): Promise<string[]> {
	try {
		const entries = await fs.readdir(root, { recursive: true });
		return entries.filter(entry => entry.endsWith(".jsonl")).map(entry => path.join(root, entry));
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/** Stream bytes `[from, to)` as batches of complete lines; resolves to the offset just past the last complete line. */
async function readLineBatches(
	file: string,
	from: number,
	to: number,
	onLines: (lines: string[]) => void,
): Promise<number> {
	let pending: Uint8Array[] = [];
	let consumed = from;
	for await (const chunk of Bun.file(file).slice(from, to).stream()) {
		const end = chunk.lastIndexOf(0x0a);
		if (end < 0) {
			pending.push(chunk.slice());
			continue;
		}
		pending.push(chunk.subarray(0, end + 1));
		const block = Buffer.concat(pending);
		consumed += block.length;
		onLines(block.toString("utf8", 0, block.length - 1).split("\n"));
		pending = end + 1 < chunk.length ? [chunk.slice(end + 1)] : [];
	}
	return consumed;
}

/**
 * Import new Claude Code and Codex activity into the stats DB. Unchanged files
 * cost one `stat`; changed files are read from their stored offset.
 */
export async function syncExternalActivity(): Promise<void> {
	const db = await initDb();
	const known = new Map<string, StoredFile>();
	for (const row of db.query("SELECT path, offset, size, mtime, parser_state FROM external_files").all() as Array<
		StoredFile & { path: string }
	>) {
		known.set(row.path, row);
	}
	const upsertRow = db.prepare(`
		INSERT INTO external_activity (key, timestamp, cost, total_tokens) VALUES (?, ?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET cost = excluded.cost, total_tokens = excluded.total_tokens
		WHERE excluded.total_tokens > external_activity.total_tokens
	`);
	const upsertFile = db.prepare(
		"INSERT OR REPLACE INTO external_files (path, offset, size, mtime, parser_state) VALUES (?, ?, ?, ?, ?)",
	);

	for (const source of sources()) {
		for (const root of source.roots) {
			for (const file of await listJsonl(root)) {
				try {
					const stat = await fs.stat(file);
					const stored = known.get(file);
					if (stored && stored.size === stat.size && stored.mtime === stat.mtimeMs) continue;
					// A shrunken file was rewritten: its stored offset and parser state no longer apply.
					const resume = stored !== undefined && stat.size >= stored.size;
					const from = resume ? stored.offset : 0;
					const state: ParserState = resume ? JSON.parse(stored.parser_state) : {};
					const rows = new Map<string, ExternalRow>();
					const offset = await readLineBatches(file, from, stat.size, lines => source.parse(lines, state, rows));
					db.transaction(() => {
						for (const [key, row] of rows) upsertRow.run(key, row.timestamp, row.cost, row.totalTokens);
						upsertFile.run(file, offset, stat.size, stat.mtimeMs, JSON.stringify(state));
					})();
				} catch (error) {
					// A file that vanished or the OS refuses to read must not fail the whole import.
					if (!(error instanceof Error && "code" in error && typeof error.code === "string")) throw error;
					logger.warn("Skipping unreadable external session file", { file, code: error.code });
				}
			}
		}
	}
}

/** Per-local-day imported activity at or after `cutoff` (Unix ms), oldest first. */
export function getExternalDailyActivity(database: Database, cutoff: number): DailyActivityPoint[] {
	// A read-only connection may predate the schema (see `readDailyActivity`).
	if (!database.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'external_activity'").get()) {
		return [];
	}
	const rows = database
		.query(`
			SELECT date(timestamp / 1000, 'unixepoch', 'localtime') AS day,
				SUM(cost) AS cost, COUNT(*) AS requests, SUM(total_tokens) AS total_tokens
			FROM external_activity WHERE timestamp >= ? GROUP BY day ORDER BY day ASC
		`)
		.all(cutoff) as Array<{ day: string; cost: number; requests: number; total_tokens: number }>;
	return rows.map(row => ({ day: row.day, cost: row.cost, requests: row.requests, totalTokens: row.total_tokens }));
}
