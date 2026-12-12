import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeliveryLedger } from "../src/ledger.ts";

const dirs: string[] = [];
function tmpDb(): { ledger: DeliveryLedger; path: string } {
	const dir = mkdtempSync(join(tmpdir(), "ledger-test-"));
	dirs.push(dir);
	const path = join(dir, "ledger.db");
	return { ledger: new DeliveryLedger(path), path };
}

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("DeliveryLedger crash redelivery", () => {
	test("pending row survives a reopen and is redelivered as-is", () => {
		const { ledger, path } = tmpDb();
		const id = ledger.enqueue("oc_1", "important reply");
		ledger.close(); // simulate crash before markDelivered
		const reopened = new DeliveryLedger(path);
		const pending = reopened.pendingRedelivery();
		expect(pending.length).toBe(1);
		expect(pending[0]).toEqual({ id, chatId: "oc_1", text: "important reply", recovered: false });
		reopened.markDelivered(id);
		expect(reopened.pendingRedelivery().length).toBe(0);
		reopened.close();
	});

	test("recovered row is flagged so redelivery can warn about duplicates", () => {
		const { ledger, path } = tmpDb();
		const id = ledger.enqueue("oc_1", "ambiguous reply");
		ledger.markRecovered(id);
		ledger.close();
		const reopened = new DeliveryLedger(path);
		const pending = reopened.pendingRedelivery();
		expect(pending[0].recovered).toBe(true);
		reopened.close();
	});

	test("delivered rows are not redelivered", () => {
		const { ledger } = tmpDb();
		const id = ledger.enqueue("oc_1", "done");
		ledger.markDelivered(id);
		expect(ledger.pendingRedelivery().length).toBe(0);
		ledger.close();
	});

	test("rows older than the freshness window are abandoned", () => {
		const { ledger } = tmpDb();
		// freshnessHours = 0 => everything is immediately stale
		const fresh = new DeliveryLedger(":memory:", 7, 0);
		fresh.enqueue("oc_1", "stale");
		expect(fresh.pendingRedelivery().length).toBe(0);
		fresh.close();
		ledger.close();
	});
});