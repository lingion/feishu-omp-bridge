import { AccessControl } from "./access.ts";
import type { ResolvedConfig } from "./config-types.ts";

/**
 * `pairing list` / `pairing approve <code>` CLI entry points.
 *
 * Concurrency: the CLI opens the same pairing.db the running bridge holds.
 * bun:sqlite opens read-write on demand and approve is a short transaction,
 * so a live bridge and a one-shot CLI invocation coexist safely.
 */

export type PairingIo = {
	out: (line: string) => void;
	err: (line: string) => void;
};

const defaultIo: PairingIo = {
	out: (s) => console.log(s),
	err: (s) => console.error(s),
};

/** List pending pairing codes; returns a process exit code. */
export function pairingList(cfg: ResolvedConfig, io: PairingIo = defaultIo): number {
	const access = new AccessControl(cfg);
	try {
		const pending = access.listPendingPairings();
		if (pending.length === 0) {
			io.out("No pending pairings.");
			return 0;
		}
		io.out(`Pending pairings (${pending.length}):`);
		for (const p of pending) {
			io.out(`  ${p.code}  ${p.openId}`);
		}
		io.out(`Approve with: bun run src/index.ts pairing approve <code>`);
		return 0;
	} finally {
		access.close();
	}
}

/** Approve one pairing code; returns a process exit code. */
export function pairingApprove(
	cfg: ResolvedConfig,
	code: string | undefined,
	io: PairingIo = defaultIo,
): number {
	if (!code) {
		io.err("usage: bun run src/index.ts pairing approve <code>");
		return 1;
	}
	const access = new AccessControl(cfg);
	try {
		const openId = access.approvePairing(code);
		if (openId === null) {
			io.err(`Pairing code ${code} not found, expired, or already approved.`);
			return 1;
		}
		io.out(`Approved ${code} for ${openId}.`);
		return 0;
	} finally {
		access.close();
	}
}