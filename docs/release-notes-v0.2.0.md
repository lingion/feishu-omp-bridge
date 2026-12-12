# feishu-omp-bridge v0.2.0

> The three advertised-but-unimplemented features land — renderMode, pairing CLI, webhook transport — on top of a delivery-correctness pass.

## What's New

### renderMode: auto / raw / card

Outbound rendering now honors `renderMode`. `auto` keeps the interactive-card streaming behavior; `raw` sends plain text messages (streaming becomes sequential appends, since text messages cannot be patched); `card` sends markdown cards, including for notification-style output. Chunk limits and overflow marking are shared across all three modes.

### pairing list / approve CLI

`bun run src/index.ts pairing list` and `pairing approve <code>` wire the pairing approval entry point to the same database the running bridge uses; approval works while the bridge is running (short SQLite transactions).

### Webhook connection mode

`connectionMode: "webhook"` now really serves HTTP event callbacks instead of silently falling back to WebSocket. Local listener with configurable `webhookPort` (default 3000) and `webhookPath` (default `/feishu/events`), challenge echo in both plain and encrypted form, verificationToken enforcement (required in webhook mode), AES-256-CBC decryption via the SDK cipher, and events flow into the exact same dispatcher/dedup/queue path as WebSocket. TLS termination is left to your reverse proxy; `X-Lark-Signature` header checking is not implemented — the auth gate is the verificationToken comparison, same defense level as the WS path.

## Fixes

- Messages are no longer processed twice when sender-name resolution is on (double enqueue), and resolved names actually appear in the prompt.
- Replayed events after reconnect no longer trigger a second agent round (event dedup, 10-minute TTL).
- Long replies are chunked by `textChunkLimit`/`chunkMode` instead of being hard-truncated at 4000 characters; replies attach to the triggering message.
- Terminal connection failures (bad credentials, retries exhausted) now restart with exponential backoff instead of going permanently silent; handshake timeout and pong watchdog catch hung and silently-dead connections.
- Clearing the typing indicator only removes the bot's own OK reaction, not the user's.
- Shutdown flush no longer drops buffered messages that have no pending timer.
- Event verification (`verificationToken`/`encryptKey`) is wired through, with environment-variable fallbacks.

## Verification

- Tests: bun test 101 pass / 0 fail across 16 files (230 assertions); tsc --noEmit clean. All local mocks — no requests to real Feishu services.

---

# feishu-omp-bridge v0.2.0

> 三个"文档宣称但未实装"的功能落地——renderMode、配对 CLI、webhook 传输——叠加一轮投递正确性修复。

## 新增

### renderMode:auto / raw / card

出站渲染现在真正消费 `renderMode`。auto 保持交互卡片流式行为;raw 纯文本直发(文本消息不可 patch,流式改为逐条追加);card 发 markdown 卡片,通知类输出同样升级。分片上限与溢出标记三模式共用。

### pairing list / approve CLI

`bun run src/index.ts pairing list` 与 `pairing approve <code>` 接通配对审批入口,与运行中的桥共用同一数据库;桥运行期间审批可用(SQLite 短事务)。

### webhook 连接模式

`connectionMode: "webhook"` 现在真的提供 HTTP 事件回调,不再静默按 WebSocket 启动。本地监听,`webhookPort`(默认 3000)与 `webhookPath`(默认 `/feishu/events`)可配;明文与加密两种 challenge 回显;webhook 模式强制 verificationToken;经 SDK cipher 做 AES-256-CBC 解密;事件进入与 WebSocket 完全相同的分发/去重/入队链路。TLS 由操作者反向代理终结;`X-Lark-Signature` 请求头校验未实装——鉴权闸门为 verificationToken 比对,与 WS 路径防御等级一致。

## 修复

- 开启发送者名字解析时消息不再被处理两次(重复入队),解析出的名字真正进入 prompt。
- 重连重放的事件不再触发第二轮 agent(事件去重,10 分钟 TTL)。
- 长回复按 `textChunkLimit`/`chunkMode` 分片,不再 4000 字符硬截断;回复挂在触发消息上。
- 终态连接失败(凭证错误、重试耗尽)按指数退避重启,不再永久静默;握手超时与 pong 看门狗兜住挂死与假连接。
- 清除打字指示只删机器人自己的 OK 表情,不误删用户的。
- 关停冲刷不再漏掉无定时器的残留缓冲。
- 事件验签(`verificationToken`/`encryptKey`)贯通,支持环境变量兜底。

## 验证

- 测试:bun test 101 通过 / 0 失败,16 个文件(230 断言);tsc --noEmit 零错误。全部本地 mock,未向真实飞书服务发请求。