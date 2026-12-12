/**
 * Restart supervisor for the Feishu long connection.
 *
 * The lark SDK retries transient reconnects internally, but on a TERMINAL
 * failure (bad credentials at boot, exhausted reconnectCount, non-retryable
 * endpoint error) it fires onError and goes silent forever — the bridge
 * process stays alive while receiving nothing. This supervisor watches that
 * terminal signal and restarts the WS client with exponential backoff +
 * jitter, resetting the backoff after every successful connection.
 */

export type SupervisorOptions = {
	/** Restart the underlying WS client (ws.start). */
	restart: () => Promise<void>;
	baseDelayMs?: number;
	maxDelayMs?: number;
	/** Full jitter in [0.5, 1.0] of the computed delay; disable in tests. */
	jitter?: boolean;
	/** Injectable timer for tests; defaults to setTimeout. */
	schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	/** Optional logger hook. */
	log?: (msg: string) => void;
};

export class ConnectionSupervisor {
	private readonly restart: () => Promise<void>;
	private readonly baseDelayMs: number;
	private readonly maxDelayMs: number;
	private readonly jitter: boolean;
	private readonly schedule: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	private readonly log: (msg: string) => void;
	private failures = 0;
	private pendingTimer: ReturnType<typeof setTimeout> | undefined;
	private scheduled = false;
	private stopped = false;

	constructor(opts: SupervisorOptions) {
		this.restart = opts.restart;
		this.baseDelayMs = opts.baseDelayMs ?? 5_000;
		this.maxDelayMs = opts.maxDelayMs ?? 120_000;
		this.jitter = opts.jitter ?? true;
		this.schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms));
		this.log = opts.log ?? ((m) => console.error(m));
	}

	/** SDK reached a terminal error state; schedule a backoff restart. */
	notifyTerminalFailure(err: Error): void {
		if (this.stopped) return;
		if (this.scheduled) return; // a restart is already scheduled
		const exp = Math.min(
			this.maxDelayMs,
			this.baseDelayMs * 2 ** Math.min(this.failures, 20),
		);
		this.failures += 1;
		const delay = this.jitter ? Math.round(exp * (0.5 + Math.random() * 0.5)) : exp;
		this.log(
			`[ws-supervisor] terminal failure (${err.message}); restart in ${delay}ms (attempt ${this.failures})`,
		);
		this.scheduled = true;
		this.pendingTimer = this.schedule(() => {
			this.scheduled = false;
			this.pendingTimer = undefined;
			if (this.stopped) return;
			this.restart().catch((e) => {
				this.log(`[ws-supervisor] restart threw: ${String(e).slice(0, 200)}`);
				// restart() rejecting counts as another terminal failure.
				this.notifyTerminalFailure(e instanceof Error ? e : new Error(String(e)));
			});
		}, delay);
		// Deliberately NOT unref'd: after a terminal failure the SDK socket is
		// closed and this timer may be the only live handle. Unref'ing it lets
		// the process exit before the restart fires — the silent death this
		// supervisor exists to prevent. stop() clears it on shutdown.
	}

	/** Connection is healthy again: reset the backoff ladder. */
	notifyConnected(): void {
		if (this.failures > 0) this.log("[ws-supervisor] connected; backoff reset");
		this.failures = 0;
	}

	/** Cancel any pending restart (shutdown). */
	stop(): void {
		this.stopped = true;
		if (this.pendingTimer) {
			clearTimeout(this.pendingTimer);
			this.pendingTimer = undefined;
		}
		this.scheduled = false;
	}
}