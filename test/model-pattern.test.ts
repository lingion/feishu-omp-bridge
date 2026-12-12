import { describe, expect, test } from "bun:test";
import { resolveModelPattern } from "../src/model-pattern.ts";

type M = { provider: string; id: string };
const models: M[] = [
	{ provider: "anthropic", id: "claude-opus-4-5" },
	{ provider: "anthropic", id: "claude-sonnet-4-5" },
	{ provider: "openai", id: "gpt-5.2" },
	{ provider: "google", id: "gemini-3-pro" },
];

describe("resolveModelPattern", () => {
	test("exact id match wins", () => {
		expect(resolveModelPattern(models, "gpt-5.2")?.id).toBe("gpt-5.2");
	});

	test("provider/id selector matches exactly", () => {
		expect(resolveModelPattern(models, "anthropic/claude-sonnet-4-5")?.id).toBe("claude-sonnet-4-5");
	});

	test("case-insensitive substring fallback", () => {
		expect(resolveModelPattern(models, "SONNET")?.id).toBe("claude-sonnet-4-5");
	});

	test("unknown pattern returns undefined", () => {
		expect(resolveModelPattern(models, "no-such-model")).toBeUndefined();
	});

	test("empty pattern returns undefined", () => {
		expect(resolveModelPattern(models, "")).toBeUndefined();
	});

	test("exact match preferred over substring when both exist", () => {
		const ms = [...models, { provider: "x", id: "opus" }];
		expect(resolveModelPattern(ms, "opus")?.provider).toBe("x");
	});
});