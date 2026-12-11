import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getDailyActivity, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { syncExternalActivity } from "@oh-my-pi/omp-stats/external-activity";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { getBundledModelReferenceIndex, resolveModelReference } from "@oh-my-pi/pi-catalog/identity";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("pi-stats-external-");

// Bundled models with flat rates, resolved the way the importer resolves ids.
const index = getBundledModelReferenceIndex();
const flat = (id: string) => {
	const model = resolveModelReference(id, index);
	return model && !model.cost.longContext && !model.cost.timeBased && model.cost.input > 0 && model.cost.output > 0
		? model
		: undefined;
};
const claudeModel = getBundledModels("anthropic")
	.map(model => flat(model.id))
	.find(model => model !== undefined);
const codexModel = getBundledModels("openai")
	.filter(model => model.id.startsWith("gpt-"))
	.map(model => flat(model.id))
	.find(model => model !== undefined);
if (!claudeModel || !codexModel) throw new Error("Expected flat-rate bundled Anthropic and OpenAI models");

/** Local noon `offset` days ago, so the local day is the same in every timezone. */
function noon(daysAgo: number, minute = 0): { iso: string; day: string } {
	const date = new Date();
	date.setDate(date.getDate() - daysAgo);
	date.setHours(12, minute, 0, 0);
	const pad = (n: number) => String(n).padStart(2, "0");
	return { iso: date.toISOString(), day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` };
}

const jsonl = (...entries: unknown[]) => `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;

function claudeLine(id: string, minute: number, usage: Record<string, number>, extra: Record<string, unknown> = {}) {
	return {
		type: "assistant",
		timestamp: noon(2, minute).iso,
		requestId: `req_${id}`,
		message: { id: `msg_${id}`, model: claudeModel?.id, usage },
		...extra,
	};
}

const turnContext = { type: "turn_context", payload: { model: codexModel?.id } };

function tokenCount(minute: number, total: number, last: { input: number; cached: number; output: number }) {
	return {
		timestamp: noon(1, minute).iso,
		type: "event_msg",
		payload: {
			type: "token_count",
			info: {
				total_token_usage: { total_tokens: total },
				last_token_usage: {
					input_tokens: last.input,
					cached_input_tokens: last.cached,
					output_tokens: last.output,
					total_tokens: last.input + last.output,
				},
			},
		},
	};
}

let claudeDir: string;
let codexDir: string;
const saved = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME };

beforeEach(() => {
	const root = isolation.current()?.join("external") ?? "";
	claudeDir = path.join(root, "claude", "projects", "proj");
	codexDir = path.join(root, "codex", "sessions", "2026", "01", "01");
	fs.mkdirSync(claudeDir, { recursive: true });
	fs.mkdirSync(codexDir, { recursive: true });
	process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
	process.env.CODEX_HOME = path.join(root, "codex");
});

afterEach(() => {
	for (const [key, value] of [
		["CLAUDE_CONFIG_DIR", saved.claude],
		["CODEX_HOME", saved.codex],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

async function activity(day: string) {
	await syncExternalActivity();
	return (await getDailyActivity()).find(point => point.day === day);
}

describe("external activity import", () => {
	it("counts a Claude message once across repeated lines and copied files", async () => {
		const first = claudeLine("a", 0, { input_tokens: 1000, output_tokens: 10 });
		// Streaming writes one line per content block; the last has the final output count.
		const final = claudeLine("a", 0, { input_tokens: 1000, output_tokens: 200 });
		const second = claudeLine("b", 1, { input_tokens: 500, output_tokens: 50 });
		fs.writeFileSync(
			path.join(claudeDir, "session.jsonl"),
			jsonl(
				first,
				final,
				second,
				claudeLine(
					"syn",
					2,
					{ input_tokens: 9, output_tokens: 9 },
					{ message: { id: "msg_syn", model: "<synthetic>", usage: { input_tokens: 9 } } },
				),
				claudeLine("zero", 3, { input_tokens: 0, output_tokens: 0 }),
				// Tool output quoting a usage block is escaped text, not a usage entry.
				{ type: "user", message: { content: 'saw {"usage":{"input_tokens":5}}' } },
			),
		);
		// A resumed session copies the earlier history into a new file.
		fs.writeFileSync(
			path.join(claudeDir, "resumed.jsonl"),
			jsonl(final, second, claudeLine("c", 4, { output_tokens: 7 })),
		);

		const point = await activity(noon(2).day);
		expect(point?.requests).toBe(3);
		expect(point?.totalTokens).toBe(1200 + 550 + 7);
		const { input, output } = claudeModel!.cost;
		expect(point?.cost).toBeCloseTo((1500 * input + 257 * output) / 1e6, 9);
	});

	it("prices unknown models at zero but still counts them", async () => {
		fs.writeFileSync(
			path.join(claudeDir, "s.jsonl"),
			jsonl(
				claudeLine(
					"x",
					0,
					{ input_tokens: 100, output_tokens: 20 },
					{ message: { id: "msg_x", model: "not-a-real-model", usage: { input_tokens: 100, output_tokens: 20 } } },
				),
			),
		);
		expect(await activity(noon(2).day)).toEqual({ day: noon(2).day, cost: 0, requests: 1, totalTokens: 120 });
	});

	it("skips unchanged Codex totals and null info, and keeps the model across an incremental tail", async () => {
		const file = path.join(codexDir, "rollout.jsonl");
		fs.writeFileSync(
			file,
			jsonl(
				turnContext,
				tokenCount(0, 1100, { input: 1000, cached: 400, output: 100 }),
				tokenCount(0, 1100, { input: 1000, cached: 400, output: 100 }),
				{ timestamp: noon(1, 1).iso, type: "event_msg", payload: { type: "token_count", info: null } },
			),
		);
		const day = noon(1).day;
		const { input, output, cacheRead } = codexModel!.cost;
		const firstCost = (600 * input + 400 * cacheRead + 100 * output) / 1e6;
		expect(await activity(day)).toEqual({ day, cost: expect.closeTo(firstCost, 9), requests: 1, totalTokens: 1100 });

		// The tail has no turn_context; the model comes from the stored parser state. The
		// first appended event repeats the last total and is skipped; the line cut short
		// mid-write only counts once its newline lands.
		const second = tokenCount(2, 1300, { input: 150, cached: 0, output: 50 });
		const third = JSON.stringify(tokenCount(3, 1500, { input: 150, cached: 0, output: 50 }));
		fs.appendFileSync(
			file,
			`${jsonl(tokenCount(0, 1100, { input: 1000, cached: 400, output: 100 }), second)}${third.slice(0, 40)}`,
		);
		const secondCost = (150 * input + 50 * output) / 1e6;
		expect(await activity(day)).toEqual({
			day,
			cost: expect.closeTo(firstCost + secondCost, 9),
			requests: 2,
			totalTokens: 1300,
		});
		fs.appendFileSync(file, `${third.slice(40)}\n`);
		expect((await activity(day))?.requests).toBe(3);

		// A forked copy replays the same events under another file name.
		fs.copyFileSync(file, path.join(codexDir, "fork.jsonl"));
		expect((await activity(day))?.requests).toBe(3);
	});

	it("reads only appended bytes and restarts a shrunken file", async () => {
		const file = path.join(claudeDir, "grow.jsonl");
		const day = noon(2).day;
		fs.writeFileSync(file, jsonl(claudeLine("aaa", 0, { input_tokens: 10, output_tokens: 1 })));
		expect((await activity(day))?.requests).toBe(1);

		// Rewrite the consumed prefix with an equal-length different id: re-reading it would add a request.
		const prefix = fs.readFileSync(file, "utf8").replace("msg_aaa", "msg_bbb");
		fs.writeFileSync(file, prefix + jsonl(claudeLine("ccc", 1, { input_tokens: 10, output_tokens: 1 })));
		expect((await activity(day))?.requests).toBe(2);

		// Rewritten shorter: its stored offset is meaningless, so it is read from the start.
		fs.writeFileSync(file, jsonl(claudeLine("d", 2, { input_tokens: 1, output_tokens: 1 })));
		expect((await activity(day))?.requests).toBe(3);
	});

	it("sums imported days with omp's own, oldest first", async () => {
		await initDb();
		const own: MessageStats = {
			sessionFile: "/tmp/session.jsonl",
			entryId: "own-1",
			folder: "/tmp/project",
			model: "own-model",
			provider: "own-provider",
			api: "openai-responses",
			timestamp: Date.parse(noon(2, 30).iso),
			duration: 1,
			ttft: 1,
			stopReason: "stop",
			errorMessage: null,
			agentType: "main",
			usage: {
				input: 5,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 10,
				cost: { input: 0.5, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 1 },
			},
		};
		insertMessageStats([own]);
		fs.writeFileSync(
			path.join(claudeDir, "s.jsonl"),
			jsonl(claudeLine("m", 0, { input_tokens: 100, output_tokens: 100 })),
		);
		fs.writeFileSync(
			path.join(codexDir, "r.jsonl"),
			jsonl(turnContext, tokenCount(0, 100, { input: 80, cached: 0, output: 20 })),
		);
		await syncExternalActivity();

		const points = await getDailyActivity();
		expect(points.map(point => point.day)).toEqual([noon(2).day, noon(1).day]);
		const [shared, codexOnly] = points;
		expect(shared.requests).toBe(2);
		expect(shared.totalTokens).toBe(210);
		expect(shared.cost).toBeCloseTo(1 + (100 * claudeModel!.cost.input + 100 * claudeModel!.cost.output) / 1e6, 9);
		expect(codexOnly.requests).toBe(1);
	});
});
