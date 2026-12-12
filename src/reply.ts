import type * as lark from "@larksuiteoapi/node-sdk";
import { splitText } from "./chunking.ts";
import type { RenderMode } from "./config-types.ts";

/**
 * Streams omp text deltas into a Feishu card (debounced patches), then
 * delivers the complete final reply as one or more cards.
 *
 * Long replies are SPLIT, not truncated: the first card is the streamed one
 * (patched to chunk 1), remaining chunks are sent as additional cards. A hard
 * cap bounds the number of cards per turn; only when the cap is hit does the
 * last card carry an explicit overflow marker.
 */

/** Max cards per turn; beyond this the tail is dropped with a visible marker. */
const MAX_CARDS_PER_TURN = 10;

export type ReplyConfig = {
	streamIntervalMs: number;
	streaming: { mode: string; chunkMode: "length" | "newline" };
	replyInThread: string;
	textChunkLimit: number;
	/** auto/card = interactive markdown card (today's behavior); raw = plain text. */
	renderMode?: RenderMode;
};

export class FeishuReply {
	private cardMessageId: string | undefined;
	private latest = "";
	private rendered = "";
	private timer: ReturnType<typeof setTimeout> | undefined;
	private chain: Promise<void> = Promise.resolve();
	private finished = false;

	constructor(
		private readonly client: lark.Client,
		private readonly chatId: string,
		private readonly cfg: ReplyConfig,
		private readonly replyToMessageId?: string,
	) {}

	update(delta: string): void {
		if (this.cfg.streaming.mode === "off" || this.finished) return;
		this.latest += delta;
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.chain = this.chain.then(() => this.flushPartial()).catch((e) =>
				console.warn("stream flush failed", e),
			);
		}, this.cfg.streamIntervalMs);
		this.timer.unref?.();
	}

	async finish(finalText: string): Promise<void> {
		this.latest = finalText || this.latest || "Turn complete.";
		this.finished = true;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		await this.chain;
		await this.flushFinal();
	}

	/** Streaming update: patch (or create) the single live card with chunk 1. */
	private async flushPartial(): Promise<void> {
		if (this.finished) return;
		const first = this.chunks()[0] ?? "…";
		if (first === this.rendered) return;
		await this.sendOrPatch(first);
		this.rendered = first;
	}

	/** Final delivery: chunk 1 into the live message, the rest as new messages. */
	private async flushFinal(): Promise<void> {
		const chunks = this.chunks();
		const first = chunks[0] ?? "…";
		// raw mode has no patchable live message: always send the final text.
		if (this.isRaw || first !== this.rendered || !this.cardMessageId) {
			await this.sendOrPatch(first);
			this.rendered = first;
		}
		for (const chunk of chunks.slice(1)) {
			await this.client.im.v1.message.create({
				params: { receive_id_type: "chat_id" },
				data: {
					receive_id: this.chatId,
					...buildOutboundPayload(this.cfg.renderMode, chunk),
				},
			});
		}
	}

	private chunks(): string[] {
		// Trim only trailing whitespace: leading whitespace may be significant
		// (indented code) and must survive chunking intact.
		const text = this.latest.replace(/\s+$/, "") || "…";
		const parts = splitText(text, {
			limit: this.cfg.textChunkLimit,
			mode: this.cfg.streaming.chunkMode,
		});
		if (parts.length <= MAX_CARDS_PER_TURN) return parts;
		const kept = parts.slice(0, MAX_CARDS_PER_TURN);
		const dropped = parts.length - MAX_CARDS_PER_TURN;
		const marker = `\n\n*(output truncated: ${dropped} more chunks omitted)*`;
		const last = kept[MAX_CARDS_PER_TURN - 1];
		kept[MAX_CARDS_PER_TURN - 1] =
			last.length + marker.length <= this.cfg.textChunkLimit
				? last + marker
				: last.slice(0, this.cfg.textChunkLimit - marker.length) + marker;
		return kept;
	}

	/** raw mode delivers plain text messages; text messages are not patchable. */
	private get isRaw(): boolean {
		return this.cfg.renderMode === "raw";
	}

	private async sendOrPatch(text: string): Promise<void> {
		const payload = buildOutboundPayload(this.cfg.renderMode, text);
		if (this.isRaw || !this.cardMessageId) {
			const res = this.replyToMessageId
				? await this.client.im.v1.message.reply({
						data: {
							...payload,
							// replyInThread enabled: root reply creates a topic thread;
							// subsequent group messages in that thread route to the same omp
							// session via groupSessionScope: group_topic (scopeKey uses thread_id).
							reply_in_thread: this.cfg.replyInThread === "enabled",
						},
						path: { message_id: this.replyToMessageId },
					})
				: await this.client.im.v1.message.create({
						params: { receive_id_type: "chat_id" },
						data: { receive_id: this.chatId, ...payload },
					});
			this.cardMessageId = res.data?.message_id;
		} else {
			await this.client.im.v1.message.patch({
				data: { content: payload.content },
				path: { message_id: this.cardMessageId },
			});
		}
	}
}

export function buildCardContent(text: string): string {
	return JSON.stringify({
		config: { wide_screen_mode: true },
		header: { template: "blue", title: { content: "omp", tag: "plain_text" } },
		elements: [{ tag: "markdown", content: text || "…" }],
	});
}

/**
 * Unified outbound rendering by renderMode:
 * - raw: plain text message (msg_type "text"), markdown left verbatim;
 * - card / auto (and unset): interactive card with a markdown element —
 *   auto keeps today's smart-card rendering unchanged.
 */
export function buildOutboundPayload(
	mode: RenderMode | undefined,
	text: string,
): { msg_type: "text" | "interactive"; content: string } {
	if (mode === "raw") {
		return { msg_type: "text", content: JSON.stringify({ text: text || "…" }) };
	}
	return { msg_type: "interactive", content: buildCardContent(text) };
}