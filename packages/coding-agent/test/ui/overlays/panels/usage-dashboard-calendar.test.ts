import { describe, expect, test } from "bun:test";
import {
	buildCalendar,
	calendarRangeText,
	type DailyActivityPoint,
	localIso,
} from "../../../../src/ui/overlays/panels/usage-dashboard-model";

// Friday 11 Dec 2026, local noon.
const NOW = new Date(2026, 11, 11, 12).getTime();
const day = (back: number, cost: number): DailyActivityPoint => ({
	day: localIso(new Date(2026, 11, 11 - back)),
	cost,
	requests: 1,
});
const points = [day(0, 1), day(6, 2), day(7, 4), day(29, 8), day(30, 16), day(364, 32), day(365, 64)];

describe("buildCalendar ranges", () => {
	test.each([
		[7, 2, 3, 2, "last 7 days"],
		[30, 5, 15, 4, "last 30 days"],
		[365, 53, 63, 6, "last year"],
	])("%i days: %i week columns, totals only inside the range", (days, weeks, cost, requests, text) => {
		const calendar = buildCalendar(points, days, NOW);
		expect(calendar.cells[0]!.length).toBe(weeks);
		expect(calendar.totalCost).toBe(cost);
		expect(calendar.totalRequests).toBe(requests);
		expect(calendar.days).toBe(days);
		expect(calendarRangeText(calendar)).toBe(text);
		// Days before the range and after today are blank cells, not zero-activity cells.
		const counted = calendar.cells.flat().filter(cell => cell !== null).length;
		expect(counted).toBe(days);
	});

	test("a width cap cuts the range to whole weeks ending today", () => {
		const calendar = buildCalendar(points, 365, NOW, 4);
		expect(calendar.cells[0]!.length).toBe(4);
		// Monday 16 Nov through Friday 11 Dec.
		expect(calendar.days).toBe(26);
		expect(calendarRangeText(calendar)).toBe("last 26 days");
		expect(calendar.totalCost).toBe(7);
	});
});
