/**
 * Inbound event/message dedup.
 *
 * Feishu long-connection delivery is at-least-once: after a reconnect (or when
 * the biz ack is slow) the platform can redeliver the same event. Without a
 * dedup gate the bridge would run the same prompt twice. Keyed by event_id
 * (falls back to message_id); TTL-bounded and capacity-bounded so a long-lived
 * process never grows this map without limit.
 */
export class EventDedup {
	private readonly seen = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly ttlMs: number;
	private readonly maxSize: number;

	constructor(ttlMs = 10 * 60_000, maxSize = 4096) {
		this.ttlMs = ttlMs;
		this.maxSize = maxSize;
	}

	/**
	 * Returns true if the key was already seen (duplicate delivery).
	 * An empty key is never a duplicate: a payload without an id must not
	 * cause unrelated messages to swallow each other.
	 */
	isDuplicate(key: string): boolean {
		if (!key) return false;
		if (this.seen.has(key)) return true;
		// FIFO eviction: Map preserves insertion order.
		while (this.seen.size >= this.maxSize) {
			const oldest = this.seen.keys().next().value;
			if (oldest === undefined) break;
			this.evict(oldest);
		}
		const timer = setTimeout(() => this.evict(key), this.ttlMs);
		timer.unref?.();
		this.seen.set(key, timer);
		return false;
	}

	/** Number of tracked keys (for tests/metrics). */
	get size(): number {
		return this.seen.size;
	}

	private evict(key: string): void {
		const timer = this.seen.get(key);
		if (timer) clearTimeout(timer);
		this.seen.delete(key);
	}
}