import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config-loader.ts";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "cfg-webhook-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function writeConfig(extra: Record<string, unknown>): string {
	const path = join(dir, "feishu-bridge.json5");
	writeFileSync(
		path,
		JSON.stringify({
			appId: "cli_test",
			appSecret: "secret",
			dmPolicy: "open",
			allowFrom: ["*"],
			dataDir: join(dir, "data"),
			ompCwd: join(dir, "ws"),
			...extra,
		}),
	);
	return path;
}

describe("connectionMode webhook config", () => {
	test("webhook mode with verificationToken loads and gets port/path defaults", () => {
		const cfg = loadConfig(
			writeConfig({ connectionMode: "webhook", verificationToken: "TOKEN_X" }),
		);
		expect(cfg.connectionMode).toBe("webhook");
		expect(cfg.webhookPort).toBe(3000);
		expect(cfg.webhookPath).toBe("/feishu/events");
	});

	test("custom webhookPort and webhookPath are honored", () => {
		const cfg = loadConfig(
			writeConfig({
				connectionMode: "webhook",
				verificationToken: "TOKEN_X",
				webhookPort: 8931,
				webhookPath: "/hooks/lark",
			}),
		);
		expect(cfg.webhookPort).toBe(8931);
		expect(cfg.webhookPath).toBe("/hooks/lark");
	});

	test("webhook mode without verificationToken fails loudly (unauthenticated HTTP)", () => {
		expect(() => loadConfig(writeConfig({ connectionMode: "webhook" }))).toThrow(
			/verificationToken/,
		);
	});

	test("websocket mode remains the default and keeps loading", () => {
		const cfg = loadConfig(writeConfig({ verificationToken: "TOKEN_X" }));
		expect(cfg.connectionMode).toBe("websocket");
		expect(cfg.webhookPort).toBe(3000);
	});

	test("unknown connectionMode is rejected", () => {
		expect(() =>
			loadConfig(writeConfig({ connectionMode: "carrier-pigeon", verificationToken: "T" })),
		).toThrow(/connectionMode/);
	});
});