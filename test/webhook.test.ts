import { describe, expect, test } from "bun:test";
import * as lark from "@larksuiteoapi/node-sdk";
import { createHash } from "node:crypto";
import { handleWebhookRequest, startWebhookServer } from "../src/webhook.ts";

/** Build a v2 event envelope as Feishu delivers it over webhook. */
function eventEnvelope(token: string | undefined, eventId: string, text = "hi") {
	return {
		schema: "2.0",
		header: {
			event_id: eventId,
			event_type: "im.message.receive_v1",
			create_time: "1700000000000",
			token: token ?? "",
			app_id: "cli_test",
			tenant_key: "tk_test",
		},
		event: {
			sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
			message: {
				message_id: `om_${eventId}`,
				chat_id: "oc_1",
				chat_type: "p2p",
				message_type: "text",
				create_time: "1700000000000",
				content: JSON.stringify({ text }),
			},
		},
	};
}

/** Recorder dispatcher: registers one message handler, records flattened payloads. */
function recorderDispatcher(token?: string, encryptKey?: string) {
	const seen: Array<Record<string, unknown>> = [];
	const dispatcher = new lark.EventDispatcher({
		verificationToken: token,
		encryptKey,
		loggerLevel: lark.LoggerLevel.fatal,
	}).register({
		"im.message.receive_v1": async (data: Record<string, unknown>) => {
			seen.push(data);
		},
	});
	return { dispatcher, seen };
}

/** Encrypt a payload the way Feishu does: base64(iv + AES-256-CBC(sha256(key))). */
async function feishuEncrypt(encryptKey: string, payload: unknown): Promise<string> {
	const key = createHash("sha256").update(encryptKey).digest();
	const iv = crypto.getRandomValues(new Uint8Array(16));
	const cipher = await crypto.subtle.importKey("raw", key, "AES-CBC", false, ["encrypt"]);
	const plain = new TextEncoder().encode(JSON.stringify(payload));
	const enc = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv }, cipher, plain));
	const out = new Uint8Array(iv.length + enc.length);
	out.set(iv, 0);
	out.set(enc, iv.length);
	return Buffer.from(out).toString("base64");
}

const baseOpts = { verificationToken: "TOKEN_X", encryptKey: undefined as string | undefined };

describe("handleWebhookRequest URL verification", () => {
	test("plaintext challenge is echoed back", async () => {
		const { dispatcher } = recorderDispatcher("TOKEN_X");
		const res = await handleWebhookRequest(
			{ type: "url_verification", challenge: "abc123", token: "TOKEN_X" },
			dispatcher,
			baseOpts,
		);
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ challenge: "abc123" });
	});

	test("challenge with a wrong token is rejected", async () => {
		const { dispatcher } = recorderDispatcher("TOKEN_X");
		const res = await handleWebhookRequest(
			{ type: "url_verification", challenge: "abc123", token: "WRONG" },
			dispatcher,
			baseOpts,
		);
		expect(res.status).toBe(401);
	});

	test("encrypted challenge is decrypted and echoed", async () => {
		const encryptKey = "test-encrypt-key";
		const { dispatcher } = recorderDispatcher("TOKEN_X", encryptKey);
		const encrypt = await feishuEncrypt(encryptKey, {
			type: "url_verification",
			challenge: "enc-challenge",
			token: "TOKEN_X",
		});
		const res = await handleWebhookRequest({ encrypt }, dispatcher, {
			verificationToken: "TOKEN_X",
			encryptKey,
		});
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ challenge: "enc-challenge" });
	});
});

describe("handleWebhookRequest token gate", () => {
	test("event with matching token reaches the dispatcher flattened", async () => {
		const { dispatcher, seen } = recorderDispatcher("TOKEN_X");
		const res = await handleWebhookRequest(eventEnvelope("TOKEN_X", "evt1"), dispatcher, baseOpts);
		expect(res.status).toBe(200);
		expect(seen.length).toBe(1);
		const message = seen[0].message as { message_id: string };
		expect(message.message_id).toBe("om_evt1");
		expect(seen[0].event_id).toBe("evt1");
	});

	test("event with mismatching token is rejected and never dispatched", async () => {
		const { dispatcher, seen } = recorderDispatcher("TOKEN_X");
		const res = await handleWebhookRequest(eventEnvelope("WRONG", "evt2"), dispatcher, baseOpts);
		expect(res.status).toBe(401);
		expect(seen.length).toBe(0);
	});

	test("v1 envelope token field is checked too", async () => {
		const { dispatcher, seen } = recorderDispatcher("TOKEN_X");
		const v1 = { token: "WRONG", type: "event_callback", event: { type: "im.message.receive_v1" } };
		const res = await handleWebhookRequest(v1, dispatcher, baseOpts);
		expect(res.status).toBe(401);
		expect(seen.length).toBe(0);
	});
});

describe("handleWebhookRequest encryption", () => {
	test("encrypted event is decrypted and dispatched", async () => {
		const encryptKey = "test-encrypt-key";
		const { dispatcher, seen } = recorderDispatcher("TOKEN_X", encryptKey);
		const encrypt = await feishuEncrypt(encryptKey, eventEnvelope("TOKEN_X", "evt3", "secret hi"));
		const res = await handleWebhookRequest({ encrypt }, dispatcher, {
			verificationToken: "TOKEN_X",
			encryptKey,
		});
		expect(res.status).toBe(200);
		expect(seen.length).toBe(1);
		const message = seen[0].message as { content: string };
		expect(JSON.parse(message.content)).toEqual({ text: "secret hi" });
	});

	test("encrypted payload without configured encryptKey is rejected explicitly", async () => {
		const { dispatcher, seen } = recorderDispatcher("TOKEN_X");
		const encrypt = await feishuEncrypt("some-key", eventEnvelope("TOKEN_X", "evt4"));
		const res = await handleWebhookRequest({ encrypt }, dispatcher, baseOpts);
		expect(res.status).toBe(400);
		expect(seen.length).toBe(0);
	});

	test("undecryptable payload is rejected, not dispatched", async () => {
		const { dispatcher, seen } = recorderDispatcher("TOKEN_X", "test-encrypt-key");
		const res = await handleWebhookRequest({ encrypt: "not-valid-base64-cipher!!" }, dispatcher, {
			verificationToken: "TOKEN_X",
			encryptKey: "test-encrypt-key",
		});
		expect(res.status).toBe(400);
		expect(seen.length).toBe(0);
	});
});

describe("handleWebhookRequest malformed input", () => {
	test("non-object body is rejected with 400", async () => {
		const { dispatcher } = recorderDispatcher();
		const res = await handleWebhookRequest("junk", dispatcher, baseOpts);
		expect(res.status).toBe(400);
	});
});

describe("startWebhookServer over local HTTP", () => {
	test("serves challenge and events on the configured path; other paths 404", async () => {
		const { dispatcher, seen } = recorderDispatcher("TOKEN_X");
		const server = startWebhookServer(dispatcher, {
			port: 0,
			path: "/feishu/events",
			verificationToken: "TOKEN_X",
		});
		try {
			const base = `http://127.0.0.1:${server.port}`;
			const challenge = await fetch(`${base}/feishu/events`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ type: "url_verification", challenge: "ping", token: "TOKEN_X" }),
			});
			expect(challenge.status).toBe(200);
			expect(await challenge.json()).toEqual({ challenge: "ping" });

			const evt = await fetch(`${base}/feishu/events`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(eventEnvelope("TOKEN_X", "evt-http")),
			});
			expect(evt.status).toBe(200);
			expect(seen.length).toBe(1);

			const missing = await fetch(`${base}/other`, { method: "POST", body: "{}" });
			expect(missing.status).toBe(404);

			const badJson = await fetch(`${base}/feishu/events`, { method: "POST", body: "not json" });
			expect(badJson.status).toBe(400);
		} finally {
			server.stop(true);
		}
	});
});