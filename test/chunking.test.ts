import { describe, expect, test } from "bun:test";
import { splitText, splitAtBoundary } from "../src/chunking.ts";

describe("splitAtBoundary", () => {
	test("short text returns a single chunk", () => {
		expect(splitText("hello", { limit: 100, mode: "length" })).toEqual(["hello"]);
	});

	test("length mode: chunks never exceed the limit and content is preserved", () => {
		const text = "x".repeat(9500);
		const chunks = splitText(text, { limit: 4000, mode: "length" });
		expect(chunks.length).toBe(3);
		for (const c of chunks) expect(c.length).toBeLessThanOrEqual(4000);
		expect(chunks.join("")).toBe(text);
	});

	test("length mode: does not split a surrogate pair (emoji) across chunks", () => {
		// 3999 ascii + emoji (2 code units) => boundary at 4000 would cut the pair.
		const text = "a".repeat(3999) + "😀" + "b".repeat(100);
		const chunks = splitText(text, { limit: 4000, mode: "length" });
		for (const c of chunks) {
			expect(/[\uD800-\uDBFF]$/.test(c)).toBe(false); // no dangling high surrogate
			expect(/^[\uDC00-\uDFFF]/.test(c)).toBe(false); // no dangling low surrogate
		}
		expect(chunks.join("")).toBe(text);
	});

	test("newline mode: splits at paragraph/newline boundaries when possible", () => {
		const para = "line one\nline two\nline three";
		const text = `${para}\n\n${para}\n\n${para}`;
		const chunks = splitText(text, { limit: 40, mode: "newline" });
		expect(chunks.length).toBeGreaterThan(1);
		for (const c of chunks) expect(c.length).toBeLessThanOrEqual(40);
		// every chunk boundary lands on a newline, not mid-word
		for (let i = 0; i < chunks.length - 1; i++) {
			expect(chunks[i].endsWith("\n") || chunks[i + 1].startsWith("\n") || chunks[i].endsWith("three")).toBe(true);
		}
		expect(chunks.join("")).toBe(text);
	});

	test("newline mode: falls back to hard split when a single line exceeds the limit", () => {
		const text = "y".repeat(9000);
		const chunks = splitText(text, { limit: 4000, mode: "newline" });
		expect(chunks.length).toBe(3);
		for (const c of chunks) expect(c.length).toBeLessThanOrEqual(4000);
		expect(chunks.join("")).toBe(text);
	});

	test("fenced code blocks are not cut mid-fence: fences are balanced per chunk", () => {
		const code = "```ts\n" + "const a = 1;\n".repeat(400) + "```";
		const chunks = splitText(code, { limit: 2000, mode: "newline" });
		expect(chunks.length).toBeGreaterThan(1);
		for (const c of chunks) {
			const fences = (c.match(/^```/gm) ?? []).length;
			expect(fences % 2).toBe(0); // every chunk has balanced fences
		}
	});

	test("fenced code in length mode (the default): balancing must not push chunks over the limit", () => {
		const code = "```ts\n" + "const a = 1;\n".repeat(400) + "```";
		const chunks = splitText(code, { limit: 2000, mode: "length" });
		expect(chunks.length).toBeGreaterThan(1);
		for (const c of chunks) {
			expect(c.length).toBeLessThanOrEqual(2000);
			const fences = (c.match(/^```/gm) ?? []).length;
			expect(fences % 2).toBe(0);
		}
	});

	test("fenced code in newline mode: every chunk stays within the limit", () => {
		const code = "```ts\n" + "const a = 1;\n".repeat(400) + "```";
		const chunks = splitText(code, { limit: 2000, mode: "newline" });
		for (const c of chunks) expect(c.length).toBeLessThanOrEqual(2000);
	});

	test("empty text yields one empty chunk (callers decide placeholder)", () => {
		expect(splitText("", { limit: 100, mode: "length" })).toEqual([""]);
	});

	test("splitAtBoundary picks the last newline within the window", () => {
		expect(splitAtBoundary("aaa\nbbb\nccc", 9)).toBe(8); // after "aaa\nbbb\n"
		expect(splitAtBoundary("aaaaaaaaaa", 5)).toBe(5); // no newline: hard cut
	});
});