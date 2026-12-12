import type * as lark from "@larksuiteoapi/node-sdk";
import { splitText } from "./chunking.ts";
import { buildOutboundPayload } from "./reply.ts";
import type { RenderMode } from "./config-types.ts";

/**
 * Unified plain-notice outbound path (command output, pairing notices, ledger
 * redelivery). renderMode semantics:
 * - auto: unchanged — plain text messages, split by textChunkLimit;
 * - raw: plain text messages (same wire shape as auto for plain notices);
 * - card: upgraded to interactive markdown cards.
 */
export async function sendTextOut(
	client: lark.Client,
	chatId: string,
	cfg: { renderMode?: RenderMode; textChunkLimit: number; streaming: { chunkMode: "length" | "newline" } },
	text: string,
): Promise<void> {
	const chunks = splitText(text, {
		limit: cfg.textChunkLimit,
		mode: cfg.streaming.chunkMode,
	});
	for (const chunk of chunks) {
		const payload =
			cfg.renderMode === "card"
				? buildOutboundPayload("card", chunk)
				: { msg_type: "text" as const, content: JSON.stringify({ text: chunk }) };
		await client.im.v1.message.create({
			params: { receive_id_type: "chat_id" },
			data: { receive_id: chatId, ...payload },
		});
	}
}