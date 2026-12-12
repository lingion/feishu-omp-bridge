import { describe, expect, test } from "bun:test";
import { eventTokenValid } from "../src/verify.ts";

describe("eventTokenValid", () => {
	test("no configured token: accept (WS transport is authenticated)", () => {
		expect(eventTokenValid(undefined, { token: "anything" })).toBe(true);
		expect(eventTokenValid("", { token: "anything" })).toBe(true);
	});

	test("matching token is accepted", () => {
		expect(eventTokenValid("TOKEN_X", { token: "TOKEN_X" })).toBe(true);
	});

	test("mismatching token is rejected (SDK v1.72 never compares it)", () => {
		expect(eventTokenValid("TOKEN_X", { token: "WRONG" })).toBe(false);
	});

	test("payload without a token field is accepted (absence is not a mismatch)", () => {
		expect(eventTokenValid("TOKEN_X", {})).toBe(true);
		expect(eventTokenValid("TOKEN_X", null)).toBe(true);
		expect(eventTokenValid("TOKEN_X", { token: "" })).toBe(true);
	});
});