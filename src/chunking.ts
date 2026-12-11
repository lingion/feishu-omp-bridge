/**
 * Outbound long-message splitting.
 *
 * Feishu text/card content has a hard size limit (~4000 chars for our render
 * path). The old behavior truncated with "(truncated)" and silently dropped
 * the tail of every long agent reply. This module splits instead:
 *
 * - "length": hard split at the limit, never cutting a surrogate pair.
 * - "newline": prefer a newline boundary near the limit; fall back to a hard
 *   split for single lines longer than the limit.
 * - Fenced code blocks (``` / ~~~) are kept balanced: when a split lands
 *   inside an open fence, the chunk is closed and the next chunk reopens the
 *   same fence, so each rendered card is valid markdown on its own.
 *
 * Invariant: chunks.join("") reproduces the original text EXCEPT for the
 * fence close/reopen markers inserted at split points inside code blocks.
 */

export type ChunkOptions = {
	limit: number;
	mode: "length" | "newline";
};

/**
 * Find the split index within text[0..limit]: the position just after the
 * last newline in the window, or `limit` when there is no newline.
 * Never splits a surrogate pair.
 */
export function splitAtBoundary(text: string, limit: number): number {
	const window = text.slice(0, limit);
	const nl = window.lastIndexOf("\n");
	let cut = nl >= 0 ? nl + 1 : limit;
	// Do not leave a dangling high surrogate at the end of the chunk.
	if (cut > 0 && cut < text.length) {
		const code = text.charCodeAt(cut - 1);
		if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
	}
	return Math.max(1, cut);
}

/** Split text into chunks of at most `limit` chars per the configured mode. */
export function splitText(text: string, opts: ChunkOptions): string[] {
	const { limit, mode } = opts;
	if (limit <= 0) throw new Error("chunk limit must be positive");
	if (text.length <= limit) return [text];

	const raw: string[] = [];
	let rest = text;
	while (rest.length > limit) {
		const cut =
			mode === "newline" ? splitAtBoundary(rest, limit) : hardCut(rest, limit);
		raw.push(rest.slice(0, cut));
		rest = rest.slice(cut);
	}
	if (rest.length > 0 || raw.length === 0) raw.push(rest);
	return balanceFences(raw);
}

/** Hard cut at the limit without splitting a surrogate pair. */
function hardCut(text: string, limit: number): number {
	let cut = limit;
	const code = text.charCodeAt(cut - 1);
	if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
	return Math.max(1, cut);
}

/**
 * Track fence state across chunks. A chunk that ends inside an open fence
 * gets a closing fence appended; the next chunk gets the same opening fence
 * prepended. Result: every chunk renders as valid markdown independently.
 */
function balanceFences(chunks: string[]): string[] {
	const out: string[] = [];
	let openFence: string | null = null; // the opening line, e.g. "```ts"
	for (const chunk of chunks) {
		let body = openFence ? `${openFence}\n${chunk}` : chunk;
		const stillOpen = scanFences(chunk, openFence);
		if (stillOpen !== null) {
			const marker = stillOpen.startsWith("~~~") ? "~~~" : "```";
			body = `${body.replace(/\n?$/, "\n")}${marker}`;
			openFence = stillOpen;
		} else {
			openFence = null;
		}
		out.push(body);
	}
	return out;
}

/**
 * Scan fence open/close lines of a raw chunk, given the fence line already
 * open from the previous chunk (null = none). Returns the still-open fence
 * line at the end of the chunk, or null when balanced.
 */
function scanFences(text: string, carriedOpen: string | null): string | null {
	let inFence = carriedOpen !== null;
	let current = carriedOpen;
	for (const line of text.split("\n")) {
		const m = line.match(/^\s*(```|~~~)/);
		if (!m) continue;
		if (inFence) {
			inFence = false;
			current = null;
		} else {
			inFence = true;
			current = line.trim();
		}
	}
	return inFence ? current : null;
}