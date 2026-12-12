import { describe, expect, test } from "bun:test";
import { FeishuReply, buildOutboundPayload } from "../src/reply.ts";
import type * as lark from "@larksuiteoapi/node-sdk";

/** Mock lark client recording every outbound call including msg_type. No network. */
function mockClient() {
	const calls: Array<{ op: string; msgType?: string; content?: string; messageId?: string }> = [];
	let n = 0;
	const client = {
		im: {
			v1: {
				message: {
					create: async (args: { data: { content: string; msg_type: string } }) => {
						n += 1;
						calls.push({ op: "create", msgType: args.data.msg_type, content: args.data.content });
						return { code: 0, data: { message_id: `om_msg_${n}` } };
					},
					patch: async (args: { data: { content: string }; path: { message_id: string } }) => {
						calls.push({ op: "patch", content: args.data.content, messageId: args.path.message_id });
						return { code: 0 };
					},
					reply: async (args: { data: { content: string; msg_type: string }; path: { message_id: string } }) => {
						n += 1;
						calls.push({ op: "reply", msgType: args.data.msg_type, content: args.data.content, messageId: args.path.message_id });
						return { code: 0, data: { message_id: `om_msg_${n}` } };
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

describe("buildOutboundPayload", () => {
	test("raw mode produces a plain text payload with the text verbatim", () => {
		const p = buildOutboundPayload("raw", "**bold** `code`");
		expect(p.msg_type).toBe("text");
		expect(JSON.parse(p.content)).toEqual({ text: "**bold** `code`" });
	});

	test("card mode produces an interactive card with a markdown element", () => {
		const p = buildOutboundPayload("card", "**bold**");
		expect(p.msg_type).toBe("interactive");
		const card = JSON.parse(p.content) as { elements: Array<{ tag: string; content: string }> };
		expect(card.elements[0].tag).toBe("markdown");
		expect(card.elements[0].content).toBe("**bold**");
	});

	test("auto mode keeps the existing interactive-card rendering", () => {
		const p = buildOutboundPayload("auto", "hello");
		expect(p.msg_type).toBe("interactive");
		const card = JSON.parse(p.content) as { elements: Array<{ tag: string; content: string }> };
		expect(card.elements[0].tag).toBe("markdown");
		expect(card.elements[0].content).toBe("hello");
	});

	test("undefined mode defaults to auto rendering", () => {
		expect(buildOutboundPayload(undefined, "hi")).toEqual(buildOutboundPayload("auto", "hi"));
	});
});

describe("FeishuReply renderMode=raw", () => {
	test("final delivery sends msg_type text with plain JSON content, no card", async () => {
		const { client, calls } = mockClient();
		const reply = new FeishuReply(client, "oc_1", { ...baseCfg, renderMode: "raw" });
		await reply.finish("hello **world**");
		expect(calls.length).toBe(1);
		expect(calls[0].op).toBe("create");
		expect(calls[0].msgType).toBe("text");
		expect(JSON.parse(calls[0].content!)).toEqual({ text: "hello **world**" });
	});

	test("long raw reply splits into multiple text messages, nothing lost", async () => {
		const { client, calls } = mockClient();
		const reply = new FeishuReply(client, "oc_1", { ...baseCfg, renderMode: "raw", textChunkLimit: 100 });
		const text = "z".repeat(250);
		await reply.finish(text);
		expect(calls.length).toBe(3);
		for (const c of calls) expect(c.msgType).toBe("text");
		const joined = calls.map((c) => (JSON.parse(c.content!) as { text: string }).text).join("");
		expect(joined).toBe(text);
	});

	test("raw mode never patches: each partial flush sends a new text message", async () => {
		const { client, calls } = mockClient();
		const cfg = { ...baseCfg, renderMode: "raw" as const, streaming: { mode: "partial" as const, chunkMode: "length" as const } };
		const reply = new FeishuReply(client, "oc_1", cfg);
		reply.update("part one ");
		await Bun.sleep(30); // let the debounce flush fire
		await reply.finish("part one final");
		expect(calls.some((c) => c.op === "patch")).toBe(false);
		expect(calls.every((c) => c.msgType === "text")).toBe(true);
		const last = calls[calls.length - 1];
		expect(JSON.parse(last.content!)).toEqual({ text: "part one final" });
	});

	test("raw mode with replyToMessageId routes through message.reply as text", async () => {
		const { client, calls } = mockClient();
		const reply = new FeishuReply(client, "oc_1", { ...baseCfg, renderMode: "raw" }, "om_inbound_1");
		await reply.finish("hi");
		expect(calls[0].op).toBe("reply");
		expect(calls[0].msgType).toBe("text");
		expect(calls[0].messageId).toBe("om_inbound_1");
	});
});

describe("FeishuReply renderMode=card", () => {
	test("final delivery sends an interactive card with markdown element", async () => {
		const { client, calls } = mockClient();
		const reply = new FeishuReply(client, "oc_1", { ...baseCfg, renderMode: "card" });
		await reply.finish("hello");
		expect(calls.length).toBe(1);
		expect(calls[0].msgType).toBe("interactive");
		const card = JSON.parse(calls[0].content!) as { elements: Array<{ tag: string; content: string }> };
		expect(card.elements[0].tag).toBe("markdown");
		expect(card.elements[0].content).toBe("hello");
	});

	test("card mode keeps streaming patch behavior (one live card)", async () => {
		const { client, calls } = mockClient();
		const cfg = { ...baseCfg, renderMode: "card" as const, streaming: { mode: "partial" as const, chunkMode: "length" as const } };
		const reply = new FeishuReply(client, "oc_1", cfg);
		reply.update("part one ");
		await Bun.sleep(30);
		await reply.finish("part one final");
		expect(calls.filter((c) => c.op === "create").length).toBe(1);
		const last = calls[calls.length - 1];
		const card = JSON.parse(last.content!) as { elements: Array<{ content: string }> };
		expect(card.elements[0].content).toBe("part one final");
	});
});

describe("FeishuReply renderMode=auto", () => {
	test("auto keeps today's interactive-card behavior end to end", async () => {
		const { client, calls } = mockClient();
		const reply = new FeishuReply(client, "oc_1", { ...baseCfg, renderMode: "auto" });
		await reply.finish("hello");
		expect(calls.length).toBe(1);
		expect(calls[0].msgType).toBe("interactive");
	});
});