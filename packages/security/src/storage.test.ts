import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AttachmentValidationError,
  LocalDiskAttachmentStorage,
  validateAttachmentBytes,
} from "./storage.js";

describe("AttachmentStorage & validation", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-storage-test-"));
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("rejects configuring storage inside apps/web/public", () => {
    expect(
      () => new LocalDiskAttachmentStorage(path.join(tempDir, "apps", "web", "public", "uploads"))
    ).toThrow(/apps\/web\/public/i);
  });

  it("validates magic headers, UTF-8 text, and rejects unsupported types like PDF", () => {
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    expect(
      validateAttachmentBytes({ filename: "screen.png", mimeType: "image/png", bytes: validPng })
    ).toBe("image/png");

    // Spoofed PNG magic header must fail
    expect(() =>
      validateAttachmentBytes({
        filename: "fake.png",
        mimeType: "image/png",
        bytes: Buffer.from("not actually a png"),
      })
    ).toThrow(AttachmentValidationError);

    // Unsupported Phase 2 PDF must fail cleanly
    expect(() =>
      validateAttachmentBytes({
        filename: "doc.pdf",
        mimeType: "application/pdf",
        bytes: Buffer.from("%PDF-1.7"),
      })
    ).toThrow(AttachmentValidationError);
  });

  it("stores, streams, deletes attachment bytes and blocks path traversal", async () => {
    const storage = new LocalDiskAttachmentStorage(tempDir);
    const payload = Buffer.from("hello nexus attachment\n", "utf8");
    const key = "11111111-1111-4111-8111-111111111111/att-1.bin";

    const putRes = await storage.put({ storageKey: key, bytes: payload, mimeType: "text/plain" });
    expect(putRes.byteSize).toBe(payload.length);

    const stream = await storage.getStream(key);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks).toString("utf8")).toBe("hello nexus attachment\n");

    await storage.delete(key);
    await expect(storage.getStream(key)).rejects.toThrow();

    await expect(
      storage.put({ storageKey: "../../escape.bin", bytes: payload, mimeType: "text/plain" })
    ).rejects.toThrow(/traversal/i);
  });
});
