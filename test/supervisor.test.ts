import { describe, expect, test } from "bun:test";
import { ConnectionSupervisor } from "../src/supervisor.ts";

describe("ConnectionSupervisor", () => {
	test("terminal failure schedules a restart", async () => {
		let restarts = 0;
		const delays: number[] = [];
		const sup = new ConnectionSupervisor({
			restart: async () => {
				restarts += 1;
			},
			baseDelayMs: 5,
			maxDelayMs: 40,
			jitter: false,
			schedule: (fn, ms) => {
				delays.push(ms);
				return setTimeout(fn, ms);
			},
		});
		sup.notifyTerminalFailure(new Error("boom"));
		await Bun.sleep(30);
		expect(restarts).toBe(1);
		expect(delays[0]).toBe(5);
	});

	test("consecutive failures back off exponentially up to the cap", async () => {
		const delays: number[] = [];
		const sup = new ConnectionSupervisor({
			restart: async () => {},
			baseDelayMs: 10,
			maxDelayMs: 80,
			jitter: false,
			// fire immediately so each failure completes its restart cycle
			schedule: (fn, ms) => {
				delays.push(ms);
				fn();
				return setTimeout(() => {}, 0);
			},
		});
		sup.notifyTerminalFailure(new Error("e1"));
		sup.notifyTerminalFailure(new Error("e2"));
		sup.notifyTerminalFailure(new Error("e3"));
		sup.notifyTerminalFailure(new Error("e4"));
		sup.notifyTerminalFailure(new Error("e5"));
		expect(delays).toEqual([10, 20, 40, 80, 80]);
	});

	test("successful connection resets the backoff", async () => {
		const delays: number[] = [];
		const sup = new ConnectionSupervisor({
			restart: async () => {},
			baseDelayMs: 10,
			maxDelayMs: 80,
			jitter: false,
			schedule: (fn, ms) => {
				delays.push(ms);
				fn();
				return setTimeout(() => {}, 0);
			},
		});
		sup.notifyTerminalFailure(new Error("e1"));
		sup.notifyTerminalFailure(new Error("e2"));
		sup.notifyConnected();
		sup.notifyTerminalFailure(new Error("e3"));
		expect(delays).toEqual([10, 20, 10]);
	});

	test("duplicate terminal failures while a restart is pending do not stack timers", async () => {
		const delays: number[] = [];
		const sup = new ConnectionSupervisor({
			restart: async () => {},
			baseDelayMs: 10,
			maxDelayMs: 80,
			jitter: false,
			schedule: (_fn, ms) => {
				delays.push(ms);
				return setTimeout(() => {}, 0);
			},
		});
		sup.notifyTerminalFailure(new Error("e1"));
		sup.notifyTerminalFailure(new Error("e1 again"));
		expect(delays.length).toBe(1);
	});

	test("pending restart keeps the process alive when no other handles remain", async () => {
		// Terminal failure closes the SDK socket; if the backoff timer is
		// unref'd the process exits before the restart ever fires — the exact
		// silent-death the supervisor exists to prevent.
		const script = `
			import { ConnectionSupervisor } from "${import.meta.dir}/../src/supervisor.ts";
			const sup = new ConnectionSupervisor({
				restart: async () => { console.log("RESTART_FIRED"); process.exit(0); },
				baseDelayMs: 100, maxDelayMs: 200, jitter: false,
				log: () => {},
			});
			sup.notifyTerminalFailure(new Error("terminal"));
		`;
		const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
		const out = await new Response(proc.stdout).text();
		const code = await proc.exited;
		expect(out).toContain("RESTART_FIRED");
		expect(code).toBe(0);
	}, 10_000);

	test("stop() cancels a pending restart", async () => {
		let restarts = 0;
		const sup = new ConnectionSupervisor({
			restart: async () => {
				restarts += 1;
			},
			baseDelayMs: 20,
			maxDelayMs: 100,
			jitter: false,
		});
		sup.notifyTerminalFailure(new Error("e1"));
		sup.stop();
		await Bun.sleep(50);
		expect(restarts).toBe(0);
	});
});