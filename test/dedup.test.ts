import { describe, expect, test } from "bun:test";
import { EventDedup } from "../src/dedup.ts";

describe("EventDedup", () => {
	test("first sighting of a key is not a duplicate", () => {
		const d = new EventDedup();
		expect(d.isDuplicate("om_1")).toBe(false);
	});

	test("second sighting of the same key is a duplicate", () => {
		const d = new EventDedup();
		d.isDuplicate("om_1");
		expect(d.isDuplicate("om_1")).toBe(true);
	});

	test("different keys are independent", () => {
		const d = new EventDedup();
		d.isDuplicate("om_1");
		expect(d.isDuplicate("om_2")).toBe(false);
	});

	test("entries expire after the TTL", async () => {
		const d = new EventDedup(30);
		d.isDuplicate("om_1");
		await Bun.sleep(60);
		expect(d.isDuplicate("om_1")).toBe(false);
	});

	test("capacity bound evicts oldest entries instead of growing forever", () => {
		const d = new EventDedup(60_000, 3);
		d.isDuplicate("a");
		d.isDuplicate("b");
		d.isDuplicate("c");
		d.isDuplicate("d"); // evicts "a"
		expect(d.size).toBeLessThanOrEqual(3);
		expect(d.isDuplicate("d")).toBe(true);
		expect(d.isDuplicate("a")).toBe(false); // was evicted
	});

	test("empty key is never treated as duplicate (missing id must not swallow messages)", () => {
		const d = new EventDedup();
		expect(d.isDuplicate("")).toBe(false);
		expect(d.isDuplicate("")).toBe(false);
	});
});