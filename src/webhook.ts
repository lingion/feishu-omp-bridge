import * as lark from "@larksuiteoapi/node-sdk";
import { eventTokenValid } from "./verify.ts";

/**
 * Webhook transport: a local HTTP listener for Feishu event callbacks
 * (connectionMode: "webhook").
 *
 * Support matrix:
 * - URL verification challenge: plaintext and encrypted, echoed back;
 * - verificationToken: compared bridge-side via eventTokenValid (the SDK
 *   dispatcher never compares the plain token field — same gate as WS);
 * - encryptKey: AES-256-CBC decryption via the SDK's exported AESCipher;
 *   an encrypted payload without a configured encryptKey is rejected 400;
 * - events go through the SAME EventDispatcher instance the WS path uses,
 *   so token gating, dedup, and enqueueing are shared unchanged.
 *
 * Note: the optional X-Lark-Signature header check is not performed; the
 * verification token comparison is the authentication gate (matching the
 * WS transport's defense level).
 */

export type WebhookOptions = {
	verificationToken?: string;
	encryptKey?: string;
};

export type WebhookResponse = {
	status: number;
	body: Record<string, unknown>;
};

/** Decrypt an `encrypt` envelope; returns null when undecryptable. */
function decryptEnvelope(encrypt: string, encryptKey: string): unknown | null {
	try {
		return JSON.parse(new lark.AESCipher(encryptKey).decrypt(encrypt));
	} catch {
		return null;
	}
}

/**
 * Handle one parsed webhook body. Pure with respect to HTTP: tests drive it
 * directly; startWebhookServer is a thin transport shell around it.
 */
export async function handleWebhookRequest(
	body: unknown,
	dispatcher: lark.EventDispatcher,
	opts: WebhookOptions,
): Promise<WebhookResponse> {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return { status: 400, body: { error: "invalid JSON body" } };
	}
	let payload = body as Record<string, unknown>;
	if (typeof payload.encrypt === "string") {
		if (!opts.encryptKey) {
			return {
				status: 400,
				body: { error: "encrypted payload received but encryptKey is not configured" },
			};
		}
		const decrypted = decryptEnvelope(payload.encrypt, opts.encryptKey);
		if (typeof decrypted !== "object" || decrypted === null) {
			return { status: 400, body: { error: "failed to decrypt payload" } };
		}
		payload = decrypted as Record<string, unknown>;
	}

	// Bridge-side token gate, shared semantics with the WS path: configured
	// token must match a present payload token; absence is not a mismatch.
	// v2 envelopes carry the token in header.token (not top level), so probe
	// both shapes; eventTokenValid itself is reused unchanged.
	const header =
		typeof payload.header === "object" && payload.header !== null
			? (payload.header as Record<string, unknown>)
			: undefined;
	const tokenCarrier =
		header && typeof header.token === "string" && header.token !== "" ? header : payload;
	if (!eventTokenValid(opts.verificationToken, tokenCarrier)) {
		return { status: 401, body: { error: "verification token mismatch" } };
	}

	// URL verification handshake: echo the challenge.
	if (payload.type === "url_verification") {
		return { status: 200, body: { challenge: payload.challenge } };
	}

	// Real events: hand to the same dispatcher the WS transport uses.
	// needCheck:false skips the SDK's X-Lark-Signature header check (headers
	// are not part of this contract); decryption/token gate ran above.
	await dispatcher.invoke(payload, { needCheck: false });
	return { status: 200, body: {} };
}

export type WebhookServerOptions = WebhookOptions & {
	port: number;
	path: string;
	hostname?: string;
};

/** Start the HTTP listener. Returns the Bun server (port resolved when 0). */
export function startWebhookServer(
	dispatcher: lark.EventDispatcher,
	opts: WebhookServerOptions,
): Bun.Server<undefined> {
	return Bun.serve({
		port: opts.port,
		hostname: opts.hostname ?? "0.0.0.0",
		async fetch(req) {
			const url = new URL(req.url);
			if (req.method !== "POST" || url.pathname !== opts.path) {
				return new Response("not found", { status: 404 });
			}
			let body: unknown;
			try {
				body = await req.json();
			} catch {
				return Response.json({ error: "invalid JSON body" }, { status: 400 });
			}
			const res = await handleWebhookRequest(body, dispatcher, opts);
			return Response.json(res.body, { status: res.status });
		},
	});
}