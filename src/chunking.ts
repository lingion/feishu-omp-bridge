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

	// Fence balancing happens DURING splitting, not after: the reopen prefix
	// and the closing marker must fit inside the limit, so each raw piece is
	// cut against a budget that reserves room for them. (Post-hoc balancing
	// produced chunks longer than `limit`, which the platform rejects.)
	const out: string[] = [];
	let rest = text;
	let openFence: string | null = null;
	while (rest.length > 0) {
		const prefix = openFence ? `${openFence}\n` : "";
		// Worst-case suffix: "\n" + "~~~" (longest closing marker) = 4 chars.
		const budget = limit - prefix.length - 4;
		if (budget < 1) {
			throw new Error("chunk limit too small to fit fence markers");
		}
		const cut =
			rest.length <= budget
				? rest.length
				: mode === "newline"
					? splitAtBoundary(rest, budget)
					: hardCut(rest, budget);
		const piece = rest.slice(0, cut);
		const stillOpen = scanFences(piece, openFence);
		let body = prefix + piece;
		if (stillOpen !== null) {
			const marker = stillOpen.startsWith("~~~") ? "~~~" : "```";
			// End the chunk on a newline before the closing marker.
			body = `${body.replace(/\n?$/, "\n")}${marker}`;
			openFence = stillOpen;
		} else {
			openFence = null;
		}
		out.push(body);
		rest = rest.slice(cut);
	}
	return out.length > 0 ? out : [""];
}

/** Hard cut at the limit without splitting a surrogate pair. */
function hardCut(text: string, limit: number): number {
	let cut = limit;
	const code = text.charCodeAt(cut - 1);
	if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
	return Math.max(1, cut);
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