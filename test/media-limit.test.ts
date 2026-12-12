import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeishuMedia } from "../src/media.ts";
import type * as lark from "@larksuiteoapi/node-sdk";

/** Mock client whose messageResource.get writes `size` bytes to the target path. */
function mockClient(size: number) {
	const client = {
		im: {
			v1: {
				messageResource: {
					get: async () => ({
						writeFile: async (path: string) => {
							writeFileSync(path, Buffer.alloc(size, 0x61));
						},
					}),
				},
			},
		},
	} as unknown as lark.Client;
	return client;
}

describe("FeishuMedia mediaMaxMb enforcement", () => {
	test("download rejects a resource larger than mediaMaxMb", async () => {
		const dir = mkdtempSync(join(tmpdir(), "media-limit-"));
		try {
			// 2 MiB resource against a 1 MiB cap
			const media = new FeishuMedia(mockClient(2 * 1024 * 1024), { mediaMaxMb: 1, dataDir: dir });
			await expect(media.download("om_1", "file_key", "image")).rejects.toThrow(/too large/i);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("downloadToPath rejects a resource larger than mediaMaxMb", async () => {
		const dir = mkdtempSync(join(tmpdir(), "media-limit-"));
		try {
			const media = new FeishuMedia(mockClient(2 * 1024 * 1024), { mediaMaxMb: 1, dataDir: dir });
			await expect(media.downloadToPath("om_1", "file_key", "file", "big.bin")).rejects.toThrow(/too large/i);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rejected oversized download does not leave the file behind in media-tmp", async () => {
		const dir = mkdtempSync(join(tmpdir(), "media-limit-"));
		try {
			const media = new FeishuMedia(mockClient(2 * 1024 * 1024), { mediaMaxMb: 1, dataDir: dir });
			await expect(media.download("om_1", "file_key", "image")).rejects.toThrow(/too large/i);
			const { readdirSync, existsSync } = await import("node:fs");
			const tmp = join(dir, "media-tmp");
			const left = existsSync(tmp) ? readdirSync(tmp) : [];
			expect(left).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rejected oversized downloadToPath does not leave the file behind in incoming", async () => {
		const dir = mkdtempSync(join(tmpdir(), "media-limit-"));
		try {
			const media = new FeishuMedia(mockClient(2 * 1024 * 1024), { mediaMaxMb: 1, dataDir: dir });
			await expect(media.downloadToPath("om_1", "file_key", "file", "big.bin")).rejects.toThrow(/too large/i);
			const { readdirSync, existsSync } = await import("node:fs");
			const inc = join(dir, "incoming");
			const left = existsSync(inc) ? readdirSync(inc) : [];
			expect(left).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("download accepts a resource within the cap", async () => {
		const dir = mkdtempSync(join(tmpdir(), "media-limit-"));
		try {
			const media = new FeishuMedia(mockClient(1024), { mediaMaxMb: 1, dataDir: dir });
			const att = await media.download("om_1", "pic.png", "image");
			expect(att.data.length).toBeGreaterThan(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});