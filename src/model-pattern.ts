/**
 * Resolve a user-supplied model pattern (from /model) against the registry's
 * available models: exact id, then provider/id, then case-insensitive
 * substring. Pure function so it is unit-testable without the omp runtime.
 */
export function resolveModelPattern<T extends { provider: string; id: string }>(
	models: T[],
	pattern: string,
): T | undefined {
	const p = pattern.trim();
	if (!p) return undefined;
	const exact = models.find((m) => m.id === p);
	if (exact) return exact;
	const slash = p.indexOf("/");
	if (slash > 0) {
		const provider = p.slice(0, slash);
		const id = p.slice(slash + 1);
		const byPair = models.find((m) => m.provider === provider && m.id === id);
		if (byPair) return byPair;
	}
	const lower = p.toLowerCase();
	return models.find((m) => m.id.toLowerCase().includes(lower));
}