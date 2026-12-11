import { describe, expect, test } from "bun:test";
import { FeishuMedia } from "../src/media.ts";
import type * as lark from "@larksuiteoapi/node-sdk";

/** Mock client: reaction list returns one app reaction and one human reaction. */
function mockClient() {
	const deleted: string[] = [];
	const client = {
		im: {
			v1: {
				messageReaction: {
					list: async () => ({
						code: 0,
						data: {
							items: [
								{
									reaction_id: "r_bot",
									operator: { operator_id: "cli_bot", operator_type: "app" },
									reaction_type: { emoji_type: "OK" },
								},
								{
									reaction_id: "r_human",
									operator: { operator_id: "ou_human", operator_type: "user" },
									reaction_type: { emoji_type: "OK" },
								},
							],
							has_more: false,
							page_token: "",
						},
					}),
					delete: async (args: { path: { reaction_id: string } }) => {
						deleted.push(args.path.reaction_id);
						return { code: 0 };
					},
				},
			},
		},
	} as unknown as lark.Client;
	return { client, deleted };
}

describe("FeishuMedia.clearTyping", () => {
	test("removes only the bot's own typing reaction, never a human's OK reaction", async () => {
		const { client, deleted } = mockClient();
		const media = new FeishuMedia(client, { mediaMaxMb: 30, dataDir: "/tmp/unused" });
		await media.clearTyping("om_1");
		expect(deleted).toEqual(["r_bot"]);
	});
});