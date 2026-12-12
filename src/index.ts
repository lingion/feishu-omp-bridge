import * as lark from "@larksuiteoapi/node-sdk";
import { loadConfig } from "./config-loader.ts";
import { AccessControl } from "./access.ts";
import { FeishuMedia } from "./media.ts";
import { OmpSessionManager } from "./omp.ts";
import { CommandRegistry, type OverrideStore } from "./commands.ts";
import { DeliveryLedger } from "./ledger.ts";
import { SessionStore } from "./store.ts";
import { scopeKey, isBotSender } from "./scope.ts";
import { buildToolsetArg, anyToolsEnabled, installLarkMcp } from "./feishu-tools.ts";
import { ChatLocks, CardActionDedup } from "./concurrency.ts";
import { install as installService, uninstall as uninstallService } from "./service.ts";
import { parsePostPayload, parseForwardPayload, parseShareChatPayload } from "./rich.ts";
import { FeishuEvents } from "./events.ts";
import { hydrateBotIdentity, messageMentionsBot, type BotIdentity } from "./mentions.ts";
import type { IncomingMessage } from "./types.ts";
import { SenderResolver } from "./sender.ts";
import { MessageBatcher, mergeBatched, type BatchedItem } from "./batcher.ts";
import { EventDedup } from "./dedup.ts";
import { FeishuReply } from "./reply.ts";
import { ConnectionSupervisor } from "./supervisor.ts";
import { eventTokenValid } from "./verify.ts";
import { sendTextOut } from "./outbound.ts";
import { pairingList, pairingApprove } from "./pairing-cli.ts";
import { startWebhookServer } from "./webhook.ts";


/** Persisted per-chat model overrides, backed by the session store. */
class ModelOverrideStore implements OverrideStore {
	private readonly store: SessionStore;
	constructor(store: SessionStore) {
		this.store = store;
	}
	getModel(chatId: string): string | undefined {
		return this.store.getModelOverride(chatId);
	}
	setModel(chatId: string, model: string | undefined): void {
		this.store.setModelOverride(chatId, model);
	}
}

class FeishuBridge {
	private readonly cfg;
	private readonly client: lark.Client;
	private readonly ws: lark.WSClient | null;
	private webhookServer: Bun.Server<undefined> | null = null;
	private readonly omp: OmpSessionManager;
	private readonly access: AccessControl;
	private readonly media: FeishuMedia;
	private readonly commands: CommandRegistry;
	private readonly ledger: DeliveryLedger;
	private readonly store: SessionStore;
	private readonly overrides: ModelOverrideStore;
	private readonly chatLocks = new ChatLocks();
	private readonly cardDedup = new CardActionDedup();
	private readonly inboundDedup = new EventDedup();
	private supervisor!: ConnectionSupervisor;
	private bot: BotIdentity = {};
	private readonly events!: FeishuEvents;
	private dispatcher!: lark.EventDispatcher;
	private senderResolver!: SenderResolver;
	private batcher!: MessageBatcher;
	private readonly queues = new Map<string, Promise<void>>();

	constructor() {
		const cfg = loadConfig();
		this.cfg = cfg;
		this.client = new lark.Client({
			appId: cfg.appId,
			appSecret: cfg.appSecret,
			domain: cfg.domainUrl,
		});
		// WS transport only exists in websocket mode; webhook mode listens on
		// local HTTP instead and must never open a long connection.
		this.ws =
			cfg.connectionMode === "websocket"
				? new lark.WSClient({
						appId: cfg.appId,
						appSecret: cfg.appSecret,
						domain: cfg.domainUrl,
						loggerLevel: lark.LoggerLevel.info,
						// Bound the WS handshake: without this a stuck DNS/proxy path hangs
						// the connect attempt forever and the retry loop never advances.
						handshakeTimeoutMs: 15_000,
						// Liveness watchdog (seconds): a silently dead socket (NAT drop)
						// emits no close event; without a pong watchdog the bridge would
						// sit "connected" and receive nothing.
						wsConfig: { pingTimeout: 30 },
						onReady: () => this.supervisor?.notifyConnected(),
						onReconnected: () => this.supervisor?.notifyConnected(),
						onReconnecting: () => console.error("[ws] reconnecting…"),
						onError: (err) => this.supervisor?.notifyTerminalFailure(err),
					})
				: null;
		if (this.ws) {
			this.supervisor = new ConnectionSupervisor({
				restart: async () => {
					console.error("[ws-supervisor] restarting WS client");
					await this.ws!.start({ eventDispatcher: this.dispatcher! });
				},
			});
		}
		this.omp = new OmpSessionManager({ cwd: cfg.ompCwd, modelPattern: cfg.ompModel });
		this.store = new SessionStore(cfg.sessionDbPath);
		this.overrides = new ModelOverrideStore(this.store);
		this.access = new AccessControl(cfg);
		this.media = new FeishuMedia(this.client, {
			mediaMaxMb: cfg.mediaMaxMb,
			dataDir: cfg.dataDir,
		});
		this.senderResolver = new SenderResolver(this.client);
		this.batcher = new MessageBatcher({}, (chatKey, items) => this.handleBatchedTurn(chatKey, items));
		this.commands = new CommandRegistry(cfg, this.overrides);
		this.events = new FeishuEvents({
			client: this.client,
			cfg,
			notify: (chatId, title, body) => this.sendCard(chatId, title, body),
		});
		this.ledger = cfg.deliveryLedger ? new DeliveryLedger(cfg.ledgerDbPath) : null!;
	}

	async run(): Promise<void> {
		// Hydrate bot identity for precise @bot detection (Hermes _hydrate_bot_identity).
		this.bot = await hydrateBotIdentity(this.client);
		console.info("[bot-identity] open_id:", this.bot.openId ?? "(unknown)", "name:", this.bot.name ?? "(unknown)");
		// Redeliver any replies orphaned by a previous crash.
		if (this.cfg.deliveryLedger) await this.redeliverPending();

	// Register lark-mcp into omp's mcp.json so omp sessions gain Feishu tools.
	if (anyToolsEnabled(this.cfg)) {
		installLarkMcp(this.cfg);
		const toolset = buildToolsetArg(this.cfg);
		console.info("[feishu-tools] lark-mcp toolset:", toolset || "(none)");
	}

		const dispatcher = new lark.EventDispatcher({
			// Verification token / encrypt key are honored when configured;
			// the WS transport itself is authenticated, so these are optional.
			verificationToken: this.cfg.verificationToken,
			encryptKey: this.cfg.encryptKey,
		}).register({
			"im.message.receive_v1": async (data) => {
				// Bridge-side token gate: the SDK never compares verificationToken
				// against the payload (WS invokes with needCheck:false), so wiring
				// it into the dispatcher alone verifies nothing. Enforce it here.
				if (!eventTokenValid(this.cfg.verificationToken, data)) {
					console.error("[verify] event token mismatch; dropping");
					return;
				}
				// At-least-once delivery: drop redelivered events (reconnect replay).
				const dedupKey = readStr(data, "event_id") || data.message?.message_id || "";
				if (this.inboundDedup.isDuplicate(dedupKey)) {
					console.error(`[dedup] duplicate event dropped key=${dedupKey}`);
					return;
				}
				this.enqueue(data).catch((e) => console.error("handle failed", e));
			},
			// swallow reaction events from our own typing indicator
			"im.message.reaction.created_v1": () => {},
			"im.message.reaction.deleted_v1": () => {},
			"im.chat.member.bot.added_v1": (d) =>
				void this.events.onBotAdded(readStr(d, "chat_id")),
			"im.chat.member.bot.deleted_v1": (d) =>
				void this.events.onBotRemoved(readStr(d, "chat_id")),
			"im.message.recalled_v1": (d) =>
				void this.events.onMessageRecalled(readStr(d, "message_id")),
			"im.message.message_read_v1": (d) => {
				const reader = readObj(d, "reader_id");
				void this.events.onMessageRead(readStr(reader, "open_id"));
			},
			"drive.notice.comment_add_v1": (d) => {
				const commenter = readObj(d, "commenter");
				void this.events.onDriveComment(readStr(d, "doc_token") || "?", readStr(commenter, "name") || "?");
			},
			"vc.meeting.meeting.created_v1": (d: unknown) => {
				const meeting = readObj(d, "meeting");
				void this.events.onMeetingInvited(readStr(meeting, "topic") || "?", readStr(meeting, "start_time"));
			},
		});

		this.dispatcher = dispatcher;
		console.info("feishu-omp bridge starting", {
			domain: this.cfg.domain,
			ompCwd: this.cfg.ompCwd,
			dmPolicy: this.cfg.dmPolicy,
			groupPolicy: this.cfg.groupPolicy,
			streaming: this.cfg.streaming.mode,
		});
		if (this.cfg.connectionMode === "webhook") {
			this.webhookServer = startWebhookServer(dispatcher, {
				port: this.cfg.webhookPort,
				path: this.cfg.webhookPath,
				verificationToken: this.cfg.verificationToken,
				encryptKey: this.cfg.encryptKey,
			});
			console.info(
				`[webhook] listening on http://0.0.0.0:${this.webhookServer.port}${this.cfg.webhookPath}` +
					(this.cfg.encryptKey ? " (encrypted payloads supported)" : " (plaintext only; set encryptKey for encryption)"),
			);
		} else {
			await this.ws!.start({ eventDispatcher: dispatcher });
		}

		process.once("SIGINT", () => void this.shutdown());
		process.once("SIGTERM", () => void this.shutdown());
	}

	private enqueue(data: IncomingMessage): Promise<void> {
		const key = scopeKey(
			this.cfg.groupSessionScope,
			data.message.chat_type,
			data.message.chat_id,
			data.sender.sender_id?.open_id ?? "?",
			data.message.thread_id,
		);
		const prev = this.queues.get(key) ?? Promise.resolve();
		const next = prev
			.catch(() => undefined)
			.then(() => this.handle(data, key))
			.catch((err) => console.error("chat handling failed", { key, err }))
			.finally(() => {
				if (this.queues.get(key) === next) this.queues.delete(key);
			});
		this.queues.set(key, next);
		return next;
	}

	private async handle(data: IncomingMessage, key: string): Promise<void> {
		// Bot loop protection: ignore other bots unless allowBots.
		if (isBotSender(data.sender.sender_type) && !this.cfg.allowBots) {
			console.error(`[skip] bot sender ignored key=${key}`);
			return;
		}
		const openId = data.sender.sender_id?.open_id ?? "";
		const isGroup = data.message.chat_type === "group";
		const mentionedBot = messageMentionsBot(data, this.bot);
		console.error(
			`[inbound] key=${key} type=${data.message.message_type} ` +
				`chatType=${data.message.chat_type} from=${openId} mentionedBot=${mentionedBot} mid=${data.message.message_id}`,
		);


		// Access control.
		const decision = isGroup
			? this.access.authorizeGroup(data.message.chat_id, openId, mentionedBot)
			: this.access.authorizeDm(openId);
		console.error(
			`[access] key=${key} policy=${isGroup ? "group" : "dm"} -> ` +
				(decision.allowed ? "allow" : `deny:${decision.reason}`),
		);
		if (!decision.allowed) {
			if (decision.pairingCode) {
				await this.sendText(data.message.chat_id, decision.reason);
			}
			return;
		}

		// Typing indicator moved to handleBatchedTurn (batch-wide).
		const { text, images } = await this.extractContent(data);
		console.error(`[content] key=${key} text=${JSON.stringify(text.slice(0, 60))} (${text.length}c) images=${images.length}`);
		// Slash commands route first.
		if (text.startsWith("/")) {
			const routed = await this.commands.route(text, {
				chatId: data.message.chat_id,
				sessionKey: key,
				openId,
				args: "",
				reply: (t) => this.sendText(data.message.chat_id, t),
				omp: this.omp,
				access: this.access,
			});
			if (routed.handled) {
				if (routed.output) await this.sendText(data.message.chat_id, routed.output);
				return;
			}
		}
		if (!text && images.length === 0) {
			await this.sendText(data.message.chat_id, "Send text or an image.");
			return;
		}
		// Inject sender display name into omp context when enabled (Hermes resolveSenderNames).
		let promptText = text || "(analyze this image)";
		if (this.cfg.resolveSenderNames && openId) {
			const name = await this.senderResolver.resolveName(openId);
			if (name && text) promptText = `[${name}]: ${promptText}`;
		}
		// Coalesce rapid messages into one omp turn (Hermes text batching).
		this.batcher.add(key, { chatId: data.message.chat_id, messageId: data.message.message_id, text: promptText, images });
	}

	private async handleBatchedTurn(key: string, items: BatchedItem[]): Promise<void> {
		const firstMsgId = items[0]?.messageId;
		if (this.cfg.typingIndicator && firstMsgId) {
			void this.media.typing(firstMsgId);
		}
		try {
			await this.chatLocks.run(key, async () => {
				const { text, images } = mergeBatched(items);
				// Apply the persisted per-chat /model override before create/resume.
				this.omp.setModel(key, this.overrides.getModel(key));
				await this.ensureSession(key);
				const chatId = items[0]?.chatId ?? "";
				const reply = new FeishuReply(this.client, chatId, this.cfg, firstMsgId);
				console.error(`[prompt] key=${key} batch=${items.length} model=${this.overrides.getModel(key) ?? this.cfg.ompModel ?? "(default)"}`);
				const full = await this.omp.prompt(key, text, (delta) => reply.update(delta), images);
				const finalText = full || "Turn complete.";
				// At-least-once durability: record before sending, confirm after.
				const ledgerId = this.cfg.deliveryLedger ? this.ledger.enqueue(chatId, finalText) : null;
				try {
					await reply.finish(finalText);
				} catch (err) {
					// Mid-send failure is ambiguous: mark recovered so the next boot
					// redelivers with a "may be a duplicate" prefix.
					if (ledgerId !== null) this.ledger.markRecovered(ledgerId);
					throw err;
				}
				if (ledgerId !== null) this.ledger.markDelivered(ledgerId);
				console.error(`[reply] key=${key} len=${full.length}c preview=${JSON.stringify(full.slice(0, 120))}`);
			});
		} finally {
			// Clear typing even when the turn failed (previously leaked on error).
			if (this.cfg.typingIndicator && firstMsgId) {
				void this.media.clearTyping(firstMsgId);
			}
		}
	}

	/** Extract text + any image attachments from an inbound message. */
	private async extractContent(
		data: IncomingMessage,
	): Promise<{
		text: string;
		images: Array<{ data: string; mimeType: string }>;
	}> {
		const msgType = data.message.message_type;
		const content = data.message.content;
		if (msgType === "text") {
			try {
				const raw = JSON.parse(content).text ?? "";
				return { text: this.replaceMentionPlaceholders(raw, data), images: [] };
			} catch {
				return { text: "", images: [] };
			}
		}
		if (msgType === "image") {
			try {
				const fileKey = JSON.parse(content).image_key;
				const att = await this.media.download(data.message.message_id, fileKey, "image");
				return { text: "", images: [{ data: att.data, mimeType: att.mimeType }] };
			} catch (err) {
				console.error("image download failed", err);
				return { text: "", images: [] };
			}
		}
		if (msgType === "post") {
			// Rich text: flatten to plain text for omp.
			return { text: parsePostPayload(content), images: [] };
		}
		if (msgType === "merge_forward") {
			return { text: parseForwardPayload(content), images: [] };
		}
		if (msgType === "share_chat") {
			return { text: parseShareChatPayload(content), images: [] };
		}
		if (msgType === "file" || msgType === "audio" || msgType === "video" || msgType === "media") {
			// Hermes model: download to a persistent path; inline text/.md content,
			// else placeholder + tell omp where the file is so its tools can read it.
			try {
				const fileKey = JSON.parse(content).file_key ?? "";
				const fileName = JSON.parse(content).file_name ?? fileKey;
				if (!fileKey) return { text: `(received a ${msgType} message)`, images: [] };
				const saved = await this.media.downloadToPath(
					data.message.message_id,
					fileKey,
					"file",
					fileName,
				);
				const inline = await this.inlineTextIfSmall(saved.path, saved.mimeType);
				if (inline) {
					return { text: `[Content of ${saved.fileName}]:\n${inline}`, images: [] };
				}
				return {
					text:
						`[Attachment: ${saved.fileName}] (saved to ${saved.path}) ` +
						`— use the read tool to open it if you need its contents.`,
					images: [],
				};
			} catch (err) {
				console.error(`${msgType} download failed`, err);
				return { text: `(received a ${msgType} message; download failed)`, images: [] };
			}
		}
		if (msgType === "sticker") {
			try {
				const fileKey = JSON.parse(content).file_key ?? "";
				if (fileKey) {
					const att = await this.media.download(data.message.message_id, fileKey, "image");
					return { text: "(received a sticker)", images: [{ data: att.data, mimeType: att.mimeType }] };
				}
			} catch {
				/* fall through */
			}
			return { text: "(received a sticker)", images: [] };
		}
		return { text: `(received a ${msgType} message; type not fully supported)`, images: [] };
	}

	/** Inline small text/.md file content (Hermes `_maybe_extract_text_document`). */
	private async inlineTextIfSmall(path: string, mimeType: string): Promise<string | null> {
		const MAX = 64 * 1024; // 64 KiB cap
		try {
			const stat = await Bun.file(path).stat();
			if (stat.size > MAX) return null;
			const ext = path.split(".").pop()?.toLowerCase() ?? "";
			const isText =
				ext === "txt" || ext === "md" ||
				mimeType === "text/plain" || mimeType === "text/markdown";
			if (!isText) return null;
			return await Bun.file(path).text();
		} catch {
			return null;
		}
	}

	/** Replace @_user_N / @_all placeholders with real names (Hermes mentions_map). */
	private replaceMentionPlaceholders(text: string, data: IncomingMessage): string {
		const mentions = data.message.mentions ?? [];
		const byKey = new Map(mentions.map((m) => [m.key, m.name]));
		const replaced = text.replace(/@_user_\d+/g, (ph) => {
			const name = byKey.get(ph);
			return name ? `@${name}` : ph;
		});
		return replaced.replace(/@_all/g, "@所有人").trim();
	}

	private async ensureSession(key: string): Promise<void> {
		const mapping = this.store.get(key);
		if (mapping) {
			try {
				await this.omp.resume(key, mapping.sessionFile);
				return;
			} catch (err) {
				console.warn("resume failed, recreating", { key, err });
			}
		}
		const managed = await this.omp.create(key);
		this.store.upsert({
			chatId: key,
			sessionFile: managed.sessionFile,
			cwd: this.cfg.ompCwd,
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		});
	}

	private async sendText(chatId: string, text: string): Promise<void> {
		// Long command output / pairing notices are split, never silently cut.
		// renderMode routing lives in sendTextOut (auto/raw = text, card = markdown card).
		await sendTextOut(this.client, chatId, this.cfg, text);
	}

	/** Send an interactive card with a title + markdown body (used by events.notify). */
	private async sendCard(chatId: string, title: string, body: string): Promise<void> {
		const card = {
			config: { wide_screen_mode: true },
			header: { template: "orange", title: { content: title, tag: "plain_text" } },
			elements: [{ tag: "markdown", content: body }],
		};
		await this.client.im.v1.message.create({
			params: { receive_id_type: "chat_id" },
			data: { receive_id: chatId, content: JSON.stringify(card), msg_type: "interactive" },
		});
	}
	/** Redeliver replies orphaned by a crash before platform confirmation. */
	private async redeliverPending(): Promise<void> {
		const pending = this.ledger.pendingRedelivery();
		for (const row of pending) {
			const text = row.recovered ? `♻️ Recovered reply (may be a duplicate):\n${row.text}` : row.text;
			try {
				await this.sendText(row.chatId, text);
				this.ledger.markDelivered(row.id);
			} catch (err) {
				// Leave the row pending so the next boot retries; previously one
				// failed redelivery aborted the whole loop and stranded the rest.
				console.error(`[ledger] redelivery failed for row ${row.id}, will retry next boot`, err);
			}
		}
		if (pending.length > 0) console.info(`[ledger] redelivered ${pending.length} orphaned replies`);
	}

	private async shutdown(): Promise<void> {
		console.info("feishu-omp bridge shutting down…");
		this.supervisor?.stop();
		this.webhookServer?.stop(true);
		// Flush buffered inbound messages so a graceful restart does not drop
		// them, and WAIT for the resulting turns: exiting mid-flush would close
		// the ledger/store under a running turn and lose the reply anyway.
		await this.batcher.flushAll();
		await this.omp.disposeAll();
		this.store.close();
		this.access.close();
		if (this.cfg.deliveryLedger) this.ledger.close();
		process.exit(0);
	}
}

/** Read a string field from an unknown event payload (type-safe, no any). */
function readStr(obj: unknown, key: string): string {
	return typeof obj === "object" && obj !== null && key in obj && typeof (obj as Record<string, unknown>)[key] === "string"
		? ((obj as Record<string, unknown>)[key] as string)
		: "";
}
/** Read an object field from an unknown payload, or null. */
function readObj(obj: unknown, key: string): unknown {
	return typeof obj === "object" && obj !== null && key in obj && typeof (obj as Record<string, unknown>)[key] === "object"
		? (obj as Record<string, unknown>)[key]
		: null;
}

async function main(): Promise<void> {
	const sub = process.argv[2];
	// `bridge pairing list|approve <code>` manages DM pairing approvals.
	// Shares pairing.db with a running bridge (short sqlite transactions).
	if (sub === "pairing") {
		const action = process.argv[3];
		const cfg = loadConfig();
		if (action === "list") {
			process.exit(pairingList(cfg));
		} else if (action === "approve") {
			process.exit(pairingApprove(cfg, process.argv[4]));
		} else {
			console.log("usage: bun run src/index.ts pairing [list|approve <code>]");
			process.exit(1);
		}
	}
	// `bridge service install|uninstall` manages the launchd agent.
	if (sub === "service") {
		const action = process.argv[3];
		const bun = process.argv[0];
		const script = process.argv[1];
		const cwd = process.cwd();
		if (action === "install") {
			console.log("installed:", installService(bun, script, cwd));
		} else if (action === "uninstall") {
			uninstallService();
			console.log("uninstalled");
		} else {
			console.log("usage: bun run src/index.ts service [install|uninstall]");
		}
		return;
	}
	await new FeishuBridge().run();
}

main().catch((err) => {
	console.error("feishu-omp bridge fatal", err);
	process.exit(1);
});
