import { describe, expect, test } from "bun:test";
import { sendTextOut } from "../src/outbound.ts";
import type * as lark from "@larksuiteoapi/node-sdk";

/** Mock lark client recording create calls with msg_type. No network. */
function mockClient() {
	const calls: Array<{ msgType: string; content: string; receiveId: string }> = [];
	const client = {
		im: {
			v1: {
				message: {
					create: async (args: {
						params: { receive_id_type: string };
						data: { receive_id: string; content: string; msg_type: string };
					}) => {
						calls.push({
							msgType: args.data.msg_type,
							content: args.data.content,
							receiveId: args.data.receive_id,
						});
						return { code: 0, data: { message_id: `om_${calls.length}` } };
					},
				},
			},
		},
	} as unknown as lark.Client;
	return { client, calls };
}

const baseCfg = { textChunkLimit: 4000, streaming: { chunkMode: "length" as const } };

describe("sendTextOut renderMode routing", () => {
	test("default (auto) sends plain text — command output behavior unchanged", async () => {
		const { client, calls } = mockClient();
		await sendTextOut(client, "oc_1", { ...baseCfg, renderMode: "auto" }, "status: ok");
		expect(calls.length).toBe(1);
		expect(calls[0].msgType).toBe("text");
		expect(JSON.parse(calls[0].content)).toEqual({ text: "status: ok" });
		expect(calls[0].receiveId).toBe("oc_1");
	});

	test("raw sends plain text verbatim", async () => {
		const { client, calls } = mockClient();
		await sendTextOut(client, "oc_1", { ...baseCfg, renderMode: "raw" }, "**md** stays literal");
		expect(calls[0].msgType).toBe("text");
		expect(JSON.parse(calls[0].content)).toEqual({ text: "**md** stays literal" });
	});

	test("card upgrades plain-text notices to an interactive markdown card", async () => {
		const { client, calls } = mockClient();
		await sendTextOut(client, "oc_1", { ...baseCfg, renderMode: "card" }, "**bold** notice");
		expect(calls[0].msgType).toBe("interactive");
		const card = JSON.parse(calls[0].content) as { elements: Array<{ tag: string; content: string }> };
		expect(card.elements[0].tag).toBe("markdown");
		expect(card.elements[0].content).toBe("**bold** notice");
	});

	test("long text is split, never silently cut, in every mode", async () => {
		for (const mode of ["auto", "raw", "card"] as const) {
			const { client, calls } = mockClient();
			const text = "z".repeat(250);
			await sendTextOut(client, "oc_1", { ...baseCfg, renderMode: mode, textChunkLimit: 100 }, text);
			expect(calls.length).toBe(3);
			const bodies = calls.map((c) => {
				const parsed = JSON.parse(c.content) as { text?: string; elements?: Array<{ content: string }> };
				return parsed.text ?? parsed.elements![0].content;
			});
			expect(bodies.join("")).toBe(text);
		}
	});
});