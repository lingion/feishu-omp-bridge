import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessControl } from "../src/access.ts";
import { pairingList, pairingApprove } from "../src/pairing-cli.ts";
import type { ResolvedConfig } from "../src/config-types.ts";

let dir: string;
let cfg: ResolvedConfig;
let lines: string[];
let errs: string[];

function captureIo() {
	return {
		out: (s: string) => void lines.push(s),
		err: (s: string) => void errs.push(s),
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pairing-cli-"));
	cfg = {
		pairingDbPath: join(dir, "pairing.db"),
		pairingTtlSeconds: 3600,
		dmPolicy: "pairing",
		allowFrom: [],
		adminAllowFrom: [],
	} as unknown as ResolvedConfig;
	lines = [];
	errs = [];
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** Seed a pending pairing through the real access-control path. */
function seedPending(openId: string): string {
	const access = new AccessControl(cfg);
	try {
		const decision = access.authorizeDm(openId);
		if (decision.allowed || !decision.pairingCode) throw new Error("expected pairing code");
		return decision.pairingCode;
	} finally {
		access.close();
	}
}

describe("pairing list", () => {
	test("empty store prints a human-readable empty notice, exit 0", () => {
		const code = pairingList(cfg, captureIo());
		expect(code).toBe(0);
		expect(lines.join("\n").toLowerCase()).toContain("no pending");
	});

	test("lists pending codes with their bound open_id", () => {
		const codeA = seedPending("ou_alice");
		const codeB = seedPending("ou_bob");
		const rc = pairingList(cfg, captureIo());
		expect(rc).toBe(0);
		const text = lines.join("\n");
		expect(text).toContain(codeA);
		expect(text).toContain("ou_alice");
		expect(text).toContain(codeB);
		expect(text).toContain("ou_bob");
	});
});

describe("pairing approve", () => {
	test("approves a pending code and prints the bound open_id, exit 0", () => {
		const code = seedPending("ou_alice");
		const rc = pairingApprove(cfg, code, captureIo());
		expect(rc).toBe(0);
		expect(lines.join("\n")).toContain("ou_alice");
		// no longer pending afterwards
		const access = new AccessControl(cfg);
		try {
			expect(access.listPendingPairings()).toEqual([]);
		} finally {
			access.close();
		}
	});

	test("approving an unknown code reports failure with exit 1", () => {
		seedPending("ou_alice");
		const rc = pairingApprove(cfg, "DEADBEEF", captureIo());
		expect(rc).toBe(1);
		expect(errs.join("\n")).toContain("DEADBEEF");
	});

	test("approving twice: second attempt fails (already approved)", () => {
		const code = seedPending("ou_alice");
		expect(pairingApprove(cfg, code, captureIo())).toBe(0);
		expect(pairingApprove(cfg, code, captureIo())).toBe(1);
	});

	test("missing code argument prints usage, exit 1", () => {
		const rc = pairingApprove(cfg, undefined, captureIo());
		expect(rc).toBe(1);
		expect(errs.join("\n").toLowerCase()).toContain("usage");
	});

	test("expired pending code cannot be approved", () => {
		const shortTtlCfg = { ...cfg, pairingTtlSeconds: 0 } as ResolvedConfig;
		const code = seedPending("ou_alice");
		// ttl 0 expires everything created before now on next access
		const rc = pairingApprove(shortTtlCfg, code, captureIo());
		expect(rc).toBe(1);
	});
});

describe("CLI shares the sqlite file with a running bridge", () => {
	test("approve via CLI while a bridge-side AccessControl holds the db open", () => {
		const bridge = new AccessControl(cfg); // simulates the running bridge
		try {
			const decision = bridge.authorizeDm("ou_carol");
			if (decision.allowed || !decision.pairingCode) throw new Error("expected pairing code");
			const rc = pairingApprove(cfg, decision.pairingCode, captureIo());
			expect(rc).toBe(0);
			expect(bridge.listPendingPairings()).toEqual([]);
		} finally {
			bridge.close();
		}
	});
});