import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { resolveContainedPath } from "./index.js";

export const ALLOWED_ATTACHMENT_MIME_TYPES = [
  "text/plain",
  "text/markdown",
  "application/json",
  "text/csv",
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;

export type AllowedAttachmentMimeType = (typeof ALLOWED_ATTACHMENT_MIME_TYPES)[number];

export const ATTACHMENT_LIMITS = {
  maxBytesPerFile: 5 * 1024 * 1024, // 5 MB
  maxFilesPerMessage: 4,
} as const;

export class AttachmentValidationError extends Error {
  readonly code: string;

  constructor(message: string, code = "INVALID_ATTACHMENT") {
    super(message);
    this.name = "AttachmentValidationError";
    this.code = code;
  }
}

export interface AttachmentStorage {
  put(input: {
    storageKey: string;
    bytes: Buffer;
    mimeType: AllowedAttachmentMimeType;
  }): Promise<{ storageKey: string; byteSize: number; sha256: string }>;
  getStream(storageKey: string): Promise<Readable>;
  delete(storageKey: string): Promise<void>;
}

const EXTENSION_MIME_ALLOWLIST: Record<string, AllowedAttachmentMimeType[]> = {
  ".txt": ["text/plain"],
  ".md": ["text/markdown", "text/plain"],
  ".json": ["application/json", "text/plain"],
  ".ts": ["text/plain"],
  ".tsx": ["text/plain"],
  ".js": ["text/plain"],
  ".py": ["text/plain"],
  ".css": ["text/plain"],
  ".html": ["text/plain"],
  ".csv": ["text/csv", "text/plain"],
  ".png": ["image/png"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".webp": ["image/webp"],
};

function hasPngMagic(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function hasJpegMagic(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function hasWebpMagic(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

export function validateAttachmentBytes(input: {
  filename: string;
  mimeType: string;
  bytes: Buffer;
}): AllowedAttachmentMimeType {
  if (input.bytes.length === 0) {
    throw new AttachmentValidationError("Attachment cannot be empty.", "EMPTY_ATTACHMENT");
  }
  if (input.bytes.length > ATTACHMENT_LIMITS.maxBytesPerFile) {
    throw new AttachmentValidationError(
      `Attachment exceeds maximum size of ${ATTACHMENT_LIMITS.maxBytesPerFile} bytes.`,
      "ATTACHMENT_TOO_LARGE"
    );
  }

  const mime = input.mimeType.toLowerCase().trim() as AllowedAttachmentMimeType;
  if (!ALLOWED_ATTACHMENT_MIME_TYPES.includes(mime)) {
    throw new AttachmentValidationError(
      `Unsupported attachment MIME type "${input.mimeType}".`,
      "UNSUPPORTED_ATTACHMENT_TYPE"
    );
  }

  const ext = path.extname(input.filename).toLowerCase();
  const allowedMimesForExt = EXTENSION_MIME_ALLOWLIST[ext];
  if (!allowedMimesForExt || !allowedMimesForExt.includes(mime)) {
    throw new AttachmentValidationError(
      `File extension "${ext || "(none)"}" does not match permitted Phase 2 types.`,
      "UNSUPPORTED_ATTACHMENT_EXTENSION"
    );
  }

  if (mime === "image/png") {
    if (!hasPngMagic(input.bytes)) {
      throw new AttachmentValidationError("Invalid PNG magic header.", "INVALID_FILE_SIGNATURE");
    }
    return mime;
  }

  if (mime === "image/jpeg") {
    if (!hasJpegMagic(input.bytes)) {
      throw new AttachmentValidationError("Invalid JPEG magic header.", "INVALID_FILE_SIGNATURE");
    }
    return mime;
  }

  if (mime === "image/webp") {
    if (!hasWebpMagic(input.bytes)) {
      throw new AttachmentValidationError("Invalid WebP magic header.", "INVALID_FILE_SIGNATURE");
    }
    return mime;
  }

  // Text-based attachments: reject NUL bytes and verify strict UTF-8
  if (input.bytes.includes(0)) {
    throw new AttachmentValidationError("Binary NUL bytes are not allowed in text attachments.", "INVALID_TEXT_CONTENT");
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
  } catch {
    throw new AttachmentValidationError("Text attachment must be valid UTF-8.", "INVALID_UTF8");
  }

  if (mime === "application/json") {
    try {
      JSON.parse(decoded);
    } catch {
      throw new AttachmentValidationError("JSON attachment is not valid JSON.", "INVALID_JSON");
    }
  }

  return mime;
}

function isPathInsideRealRoot(realRoot: string, realCandidate: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const root = norm(realRoot);
  const cand = norm(realCandidate);
  return cand === root || cand.startsWith(`${root}${path.sep}`);
}

export class LocalDiskAttachmentStorage implements AttachmentStorage {
  readonly rootDir: string;

  constructor(rootDir: string) {
    const resolved = path.resolve(rootDir);
    const normalizedSegments = resolved.toLowerCase().split(path.sep);
    // Guard against misconfiguring attachment storage inside Next.js public assets
    for (let i = 0; i < normalizedSegments.length - 1; i++) {
      if (normalizedSegments[i] === "web" && normalizedSegments[i + 1] === "public") {
        throw new Error("NEXUS_STORAGE_DIR must never point inside apps/web/public.");
      }
    }
    this.rootDir = resolved;
  }

  private async resolveVerifiedTarget(
    storageKey: string,
    opts: { allowMissingRoot?: boolean } = {}
  ): Promise<string> {
    const lexicalTarget = resolveContainedPath(this.rootDir, storageKey);

    let realRoot: string;
    try {
      const rootStat = await fs.lstat(this.rootDir);
      if (rootStat.isSymbolicLink()) {
        throw new Error("Attachment storage root cannot be a symbolic link.");
      }
      realRoot = await fs.realpath(this.rootDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (opts.allowMissingRoot && code === "ENOENT") {
        return lexicalTarget;
      }
      throw err;
    }

    // Walk every existing segment along the relative path to block directory/file symlinks
    const rel = path.relative(this.rootDir, lexicalTarget);
    const segments = rel.split(path.sep).filter(Boolean);
    let cursor = this.rootDir;
    for (const seg of segments) {
      cursor = path.join(cursor, seg);
      try {
        const st = await fs.lstat(cursor);
        if (st.isSymbolicLink()) {
          throw new Error("Symbolic links are not permitted inside attachment storage.");
        }
        const realSeg = await fs.realpath(cursor);
        if (!isPathInsideRealRoot(realRoot, realSeg)) {
          throw new Error("Resolved realpath escaped attachment storage root.");
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          break;
        }
        throw err;
      }
    }

    return lexicalTarget;
  }

  async put(input: {
    storageKey: string;
    bytes: Buffer;
    mimeType: AllowedAttachmentMimeType;
  }): Promise<{ storageKey: string; byteSize: number; sha256: string }> {
    const lexicalTarget = resolveContainedPath(this.rootDir, input.storageKey);
    await fs.mkdir(this.rootDir, { recursive: true });
    const targetPath = await this.resolveVerifiedTarget(input.storageKey);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    // Re-verify after mkdir in case any intermediate parent was replaced
    await this.resolveVerifiedTarget(input.storageKey);

    const tempPath = `${lexicalTarget}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tempPath, input.bytes, { flag: "wx" });
      await fs.rename(tempPath, targetPath);
    } finally {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
    }

    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    return {
      storageKey: input.storageKey,
      byteSize: input.bytes.length,
      sha256,
    };
  }

  async getStream(storageKey: string): Promise<Readable> {
    const targetPath = await this.resolveVerifiedTarget(storageKey);
    const st = await fs.lstat(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error("Attachment target is missing or not a regular file.");
    }
    return createReadStream(targetPath);
  }

  async delete(storageKey: string): Promise<void> {
    const targetPath = await this.resolveVerifiedTarget(storageKey, { allowMissingRoot: true });
    await fs.rm(targetPath, { force: true });
  }
}
