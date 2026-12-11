/**
 * Event verification-token check.
 *
 * The lark SDK (v1.72) stores verificationToken on the EventDispatcher but
 * never compares it against the event payload: the WS path invokes handlers
 * with needCheck:false, and even the webhook signature path does not check
 * the plain `token` field. Wiring the token into the dispatcher alone is
 * therefore a no-op — this bridge-side gate performs the actual comparison.
 *
 * Semantics:
 * - no configured token: accept (the WS transport itself is authenticated);
 * - payload carries a token field: it must equal the configured token;
 * - payload without a token field: accept (absence is not a mismatch).
 */
export function eventTokenValid(
	configuredToken: string | undefined,
	payload: unknown,
): boolean {
	if (!configuredToken) return true;
	if (typeof payload !== "object" || payload === null) return true;
	const token = (payload as Record<string, unknown>).token;
	if (typeof token !== "string" || token === "") return true;
	return token === configuredToken;
}