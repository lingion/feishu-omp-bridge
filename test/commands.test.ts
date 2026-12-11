import { describe, expect, test } from "bun:test";
import { CommandRegistry, type OverrideStore } from "../src/commands.ts";
import type { ResolvedConfig } from "../src/config-types.ts";
import type { OmpSessionManager } from "../src/omp.ts";
import type { AccessControl } from "../src/access.ts";

/** Minimal config for command routing tests. */
const cfg = {
	domain: "feishu",
	ompCwd: "/tmp/ws",
	ompModel: undefined,
	dmPolicy: "allowlist",
	groupPolicy: "allowlist",
	adminAllowFrom: [],
	userAllowedCommands: ["help", "status", "model"],
} as unknown as ResolvedConfig;

function fakeOmp() {
	const calls: Array<{ op: string; key: string; arg?: string }> = [];
	return {
		calls,
		omp: {
			dispose: async (key: string) => {
				calls.push({ op: "dispose", key });
			},
			abort: async (key: string) => {
				calls.push({ op: "abort", key });
				return true;
			},
			getContextUsage: async (key: string) => {
				calls.push({ op: "usage", key });
				return "usage-json";
			},
			listNamed: async (key: string) => {
				calls.push({ op: "list", key });
				return [];
			},
			resumeNamed: async (key: string, name: string) => {
				calls.push({ op: "resumeNamed", key, arg: name });
				return true;
			},
		} as unknown as OmpSessionManager,
	};
}

function fakeAccess(): AccessControl {
	return {
		tier: () => "admin",
		userMayRunCommand: () => true,
	} as unknown as AccessControl;
}

function memOverrides(): OverrideStore & { map: Map<string, string> } {
	const map = new Map<string, string>();
	return {
		map,
		getModel: (k) => map.get(k),
		setModel: (k, m) => {
			if (m) map.set(k, m);
			else map.delete(k);
		},
	};
}

describe("CommandRegistry session scoping", () => {
	test("/reset targets the session scope key, not the raw chat_id", async () => {
		const { omp, calls } = fakeOmp();
		const reg = new CommandRegistry(cfg, memOverrides());
		const out = await reg.route("/reset", {
			chatId: "oc_raw_chat",
			sessionKey: "dm:ou_alice",
			openId: "ou_alice",
			args: "",
			reply: async () => {},
			omp,
			access: fakeAccess(),
		});
		expect(out.handled).toBe(true);
		expect(calls).toEqual([{ op: "dispose", key: "dm:ou_alice" }]);
	});

	test("/stop aborts the turn under the session scope key", async () => {
		const { omp, calls } = fakeOmp();
		const reg = new CommandRegistry(cfg, memOverrides());
		await reg.route("/stop", {
			chatId: "oc_raw_chat",
			sessionKey: "grp:oc_1:u:ou_bob",
			openId: "ou_bob",
			args: "",
			reply: async () => {},
			omp,
			access: fakeAccess(),
		});
		expect(calls[0]).toEqual({ op: "abort", key: "grp:oc_1:u:ou_bob" });
	});

	test("/model stores the override under the session scope key (prompt path reads the same key)", async () => {
		const { omp } = fakeOmp();
		const overrides = memOverrides();
		const reg = new CommandRegistry(cfg, overrides);
		await reg.route("/model claude-x", {
			chatId: "oc_raw_chat",
			sessionKey: "dm:ou_alice",
			openId: "ou_alice",
			args: "",
			reply: async () => {},
			omp,
			access: fakeAccess(),
		});
		expect(overrides.getModel("dm:ou_alice")).toBe("claude-x");
		expect(overrides.getModel("oc_raw_chat")).toBeUndefined();
	});

	test("/model with no args reports the override stored under the session key", async () => {
		const { omp } = fakeOmp();
		const overrides = memOverrides();
		overrides.setModel("dm:ou_alice", "claude-y");
		const reg = new CommandRegistry(cfg, overrides);
		const out = await reg.route("/model", {
			chatId: "oc_raw_chat",
			sessionKey: "dm:ou_alice",
			openId: "ou_alice",
			args: "",
			reply: async () => {},
			omp,
			access: fakeAccess(),
		});
		expect(out.output).toContain("claude-y");
	});

	test("/usage reads the session under the scope key", async () => {
		const { omp, calls } = fakeOmp();
		const reg = new CommandRegistry(cfg, memOverrides());
		await reg.route("/usage", {
			chatId: "oc_raw_chat",
			sessionKey: "dm:ou_alice",
			openId: "ou_alice",
			args: "",
			reply: async () => {},
			omp,
			access: fakeAccess(),
		});
		expect(calls[0]).toEqual({ op: "usage", key: "dm:ou_alice" });
	});

	test("unknown command is handled with a hint", async () => {
		const { omp } = fakeOmp();
		const reg = new CommandRegistry(cfg, memOverrides());
		const out = await reg.route("/nope", {
			chatId: "c",
			sessionKey: "k",
			openId: "o",
			args: "",
			reply: async () => {},
			omp,
			access: fakeAccess(),
		});
		expect(out.handled).toBe(true);
		expect(out.output).toContain("/help");
	});

	test("non-slash text is not handled", async () => {
		const { omp } = fakeOmp();
		const reg = new CommandRegistry(cfg, memOverrides());
		const out = await reg.route("hello world", {
			chatId: "c",
			sessionKey: "k",
			openId: "o",
			args: "",
			reply: async () => {},
			omp,
			access: fakeAccess(),
		});
		expect(out.handled).toBe(false);
	});
});