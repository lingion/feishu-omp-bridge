import { describe, expect, test } from "bun:test";
import { MessageBatcher, mergeBatched, type BatchedItem } from "../src/batcher.ts";

function item(text: string, messageId = "om_x"): BatchedItem {
	return { chatId: "oc_1", messageId, text, images: [] };
}

describe("MessageBatcher", () => {
	test("rapid messages coalesce into one flush after the quiet period", async () => {
		const flushes: BatchedItem[][] = [];
		const b = new MessageBatcher({ delayMs: 30 }, async (_k, items) => {
			flushes.push(items);
		});
		b.add("k", item("one", "om_1"));
		b.add("k", item("two", "om_2"));
		b.add("k", item("three", "om_3"));
		await Bun.sleep(80);
		expect(flushes.length).toBe(1);
		expect(flushes[0].map((i) => i.text)).toEqual(["one", "two", "three"]);
	});

	test("capacity flush fires immediately at maxMessages", async () => {
		const flushes: BatchedItem[][] = [];
		const b = new MessageBatcher({ delayMs: 5000, maxMessages: 2 }, async (_k, items) => {
			flushes.push(items);
		});
		b.add("k", item("a", "om_1"));
		b.add("k", item("b", "om_2"));
		await Bun.sleep(10);
		expect(flushes.length).toBe(1);
		expect(flushes[0].length).toBe(2);
	});

	test("flushAll drains buffers even without an armed timer", async () => {
		const flushes: BatchedItem[][] = [];
		const b = new MessageBatcher({ delayMs: 5000, maxMessages: 2 }, async (_k, items) => {
			flushes.push(items);
		});
		// capacity flush removes the timer; a following add re-arms it, but a
		// capacity flush followed by shutdown must still drain any residue.
		b.add("k", item("a", "om_1"));
		b.add("k", item("b", "om_2")); // capacity flush, timer cleared
		b.add("k", item("c", "om_3")); // new buffer + timer
		b.flushAll();
		await Bun.sleep(10);
		expect(flushes.length).toBe(2);
		expect(flushes[1].map((i) => i.text)).toEqual(["c"]);
	});

	test("flushAll resolves only after in-flight flush handlers complete (shutdown must not exit mid-turn)", async () => {
		let completed = false;
		const b = new MessageBatcher({ delayMs: 5000 }, async () => {
			await Bun.sleep(50);
			completed = true;
		});
		b.add("k", item("a", "om_1"));
		await b.flushAll();
		expect(completed).toBe(true);
	});

	test("different chats flush independently", async () => {
		const flushes: Array<[string, number]> = [];
		const b = new MessageBatcher({ delayMs: 20 }, async (k, items) => {
			flushes.push([k, items.length]);
		});
		b.add("k1", item("a"));
		b.add("k2", item("b"));
		await Bun.sleep(60);
		expect(flushes.length).toBe(2);
		expect(new Set(flushes.map((f) => f[0]))).toEqual(new Set(["k1", "k2"]));
	});

	test("mergeBatched joins text and collects images", () => {
		const merged = mergeBatched([
			{ chatId: "c", messageId: "1", text: "hello", images: [{ data: "a", mimeType: "image/png" }] },
			{ chatId: "c", messageId: "2", text: "world", images: [] },
		]);
		expect(merged.text).toBe("hello\n\nworld");
		expect(merged.images.length).toBe(1);
	});
});