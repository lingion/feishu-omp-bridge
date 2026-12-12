import { describe, expect, test } from "bun:test";
import { FeishuReply } from "../src/reply.ts";
import type * as lark from "@larksuiteoapi/node-sdk";

/** Mock lark client recording every outbound call. No network. */
function mockClient() {
	const calls: Array<{ op: string; content?: string; messageId?: string }> = [];
	let n = 0;
	const client = {
		im: {
			v1: {
				message: {
					create: async (args: { data: { content: string } }) => {
						n += 1;
						calls.push({ op: "create", content: args.data.content });
						return { code: 0, data: { message_id: `om_card_${n}` } };
					},
					patch: async (args: { data: { content: string }; path: { message_id: string } }) => {
						calls.push({ op: "patch", content: args.data.content, messageId: args.path.message_id });
						return { code: 0 };
					},
					reply: async (args: { data: { content: string }; path: { message_id: string } }) => {
						n += 1;
						calls.push({ op: "reply", content: args.data.content, messageId: args.path.message_id });
						return { code: 0, data: { message_id: `om_card_${n}` } };
					},
				},
			},
		},
	} as unknown as lark.Client;
	return { client, calls };
}

const baseCfg = {
	streamIntervalMs: 10,
	streaming: { mode: "off" as const, chunkMode: "length" as const },
	replyInThread: "disabled",
	textChunkLimit: 4000,
};

/** Extract markdown body from a card content JSON string. */
function cardBody(content: string): string {
	const card = JSON.parse(content) as { elements: Array<{ content: string }> };
	return card.elements[0].content;
}

describe("FeishuReply final delivery", () => {
	test("short reply sends exactly one card", async () => {
		const { client, calls } = mockClient();
		const reply = new FeishuReply(client, "oc_1", baseCfg);
		await reply.finish("hello world");
		expect(calls.length).toBe(1);
		expect(cardBody(calls[0].content!)).toBe("hello world");
	});

	test("long reply is split into multiple cards, nothing truncated", async () => {
		const { client, calls } = mockClient();
		const reply = new FeishuReply(client, "oc_1", baseCfg);
		const text = "word ".repeat(2000).trimEnd(); // ~9999 chars, no trailing space
		await reply.finish(text);
		expect(calls.length).toBe(3); // 4000 + 4000 + remainder
		const bodies = calls.map((c) => cardBody(c.content!));
		for (const b of bodies) expect(b.length).toBeLessThanOrEqual(4000);
		expect(bodies.join("")).toBe(text);
		expect(bodies.join("")).not.toContain("(truncated)");
	});

	test("newline chunk mode is honored from config", async () => {
		const { client, calls } = mockClient();
		const cfg = { ...baseCfg, streaming: { mode: "off" as const, chunkMode: "newline" as const }, textChunkLimit: 50 };
		const reply = new FeishuReply(client, "oc_1", cfg);
		const text = "aaa bbb ccc\n".repeat(10).trimEnd(); // newlines every 12
		await reply.finish(text);
		expect(calls.length).toBeGreaterThan(1);
		const bodies = calls.map((c) => cardBody(c.content!));
		expect(bodies.join("")).toBe(text);
		// chunks end at newline boundaries
		for (const b of bodies.slice(0, -1)) expect(b.endsWith("\n")).toBe(true);
	});

	test("custom textChunkLimit is honored (not hardcoded 4000)", async () => {
		const { client, calls } = mockClient();
		const reply = new FeishuReply(client, "oc_1", { ...baseCfg, textChunkLimit: 100 });
		await reply.finish("z".repeat(250));
		expect(calls.length).toBe(3);
		for (const c of calls) expect(cardBody(c.content!).length).toBeLessThanOrEqual(100);
	});

	test("replyToMessageId routes the first card through message.reply", async () => {
		const { client, calls } = mockClient();
		const reply = new FeishuReply(client, "oc_1", baseCfg, "om_inbound_1");
		await reply.finish("hi");
		expect(calls[0].op).toBe("reply");
		expect(calls[0].messageId).toBe("om_inbound_1");
	});

	test("streaming mode: intermediate flush patches one card, finish delivers all chunks", async () => {
		const { client, calls } = mockClient();
		const cfg = { ...baseCfg, streaming: { mode: "partial" as const, chunkMode: "length" as const } };
		const reply = new FeishuReply(client, "oc_1", cfg);
		reply.update("part one ");
		await Bun.sleep(30); // let the debounce flush fire
		reply.update("part two");
		await reply.finish("part one part two");
		// exactly one card created; final content complete
		const creates = calls.filter((c) => c.op === "create");
		expect(creates.length).toBe(1);
		const last = calls[calls.length - 1];
		expect(cardBody(last.content!)).toBe("part one part two");
	});

	test("very long replies are capped to a bounded number of cards with an explicit overflow marker", async () => {
		const { client, calls } = mockClient();
		const reply = new FeishuReply(client, "oc_1", { ...baseCfg, textChunkLimit: 100 });
		await reply.finish("q".repeat(100 * 50)); // would be 50 cards
		expect(calls.length).toBeLessThanOrEqual(10);
		const lastBody = cardBody(calls[calls.length - 1].content!);
		expect(lastBody).toContain("truncated");
	});
});