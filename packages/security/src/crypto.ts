import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export interface CredentialEncryptionContext {
  workspaceId: string;
  credentialId: string;
  providerKey: string;
}

export interface EncryptedCredentialPayload {
  encryptedSecret: string;
  encryptionVersion: 1;
  keyVersion: number;
  keyFingerprint: string;
}

export interface MasterKeyRingConfig {
  activeKeyVersion: number;
  keys: Record<number, Buffer>;
}

const ENVELOPE_RE = /^enc:v1:k(\d+):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/;
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;

export function parseMasterKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  if (HEX_KEY_RE.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const decoded = Buffer.from(trimmed, "base64");
  if (decoded.length === 32) {
    return decoded;
  }
  throw new Error("Master key must be 32 bytes (64 hex characters or 32-byte base64).");
}

export function loadMasterKeyRingFromEnv(
  env: Record<string, string | undefined> = process.env
): MasterKeyRingConfig {
  const activeVersion = Number.parseInt(env.NEXUS_ACTIVE_KEY_VERSION ?? "1", 10);
  if (!Number.isInteger(activeVersion) || activeVersion < 1) {
    throw new Error("NEXUS_ACTIVE_KEY_VERSION must be a positive integer.");
  }

  const keys: Record<number, Buffer> = {};
  if (env.NEXUS_MASTER_KEYS_JSON) {
    const parsed = JSON.parse(env.NEXUS_MASTER_KEYS_JSON) as Record<string, string>;
    for (const [verStr, material] of Object.entries(parsed)) {
      const ver = Number.parseInt(verStr, 10);
      if (!Number.isInteger(ver) || ver < 1) {
        throw new Error(`Invalid key version in NEXUS_MASTER_KEYS_JSON: ${verStr}`);
      }
      keys[ver] = parseMasterKeyMaterial(material);
    }
  }

  if (env.NEXUS_MASTER_KEY) {
    // Active master key fills activeVersion unless explicitly overridden in key ring JSON
    keys[activeVersion] ??= parseMasterKeyMaterial(env.NEXUS_MASTER_KEY);
  }

  if (!keys[activeVersion]) {
    throw new Error(
      `Active master key version ${activeVersion} is not configured (set NEXUS_MASTER_KEY or NEXUS_MASTER_KEYS_JSON).`
    );
  }

  return { activeKeyVersion: activeVersion, keys };
}

function buildAad(context: CredentialEncryptionContext): Buffer {
  if (!context.workspaceId || !context.credentialId || !context.providerKey) {
    throw new Error("Encryption context requires workspaceId, credentialId, and providerKey.");
  }
  return Buffer.from(
    `${context.workspaceId}:${context.credentialId}:${context.providerKey}`,
    "utf8"
  );
}

export function computeSecretFingerprint(plaintext: string): string {
  const digest = createHash("sha256").update(plaintext, "utf8").digest("hex").slice(0, 8);
  const suffix = plaintext.length >= 8 ? `...${plaintext.slice(-4)}` : "****";
  return `${suffix} (${digest})`;
}

export class CredentialCipher {
  private readonly activeKeyVersion: number;
  private readonly keys: Map<number, Buffer>;

  constructor(config: MasterKeyRingConfig) {
    this.activeKeyVersion = config.activeKeyVersion;
    this.keys = new Map<number, Buffer>();
    for (const [verStr, buf] of Object.entries(config.keys)) {
      const ver = Number(verStr);
      if (buf.length !== 32) {
        throw new Error(`Key version ${ver} must be exactly 32 bytes.`);
      }
      this.keys.set(ver, Buffer.from(buf));
    }
    if (!this.keys.has(this.activeKeyVersion)) {
      throw new Error(`Missing active key version ${this.activeKeyVersion} in key ring.`);
    }
  }

  get currentKeyVersion(): number {
    return this.activeKeyVersion;
  }

  encrypt(
    plaintext: string,
    context: CredentialEncryptionContext
  ): EncryptedCredentialPayload {
    if (!plaintext) {
      throw new Error("Cannot encrypt an empty secret.");
    }
    const key = this.keys.get(this.activeKeyVersion);
    if (!key) {
      throw new Error(`Active key version ${this.activeKeyVersion} not found.`);
    }

    const iv = randomBytes(12);
    const aad = buildAad(context);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();

    const encryptedSecret = [
      "enc",
      "v1",
      `k${this.activeKeyVersion}`,
      iv.toString("base64url"),
      tag.toString("base64url"),
      ciphertext.toString("base64url"),
    ].join(":");

    return {
      encryptedSecret,
      encryptionVersion: 1,
      keyVersion: this.activeKeyVersion,
      keyFingerprint: computeSecretFingerprint(plaintext),
    };
  }

  decrypt(envelope: string, context: CredentialEncryptionContext): string {
    const match = ENVELOPE_RE.exec(envelope);
    if (!match?.[1] || !match[2] || !match[3] || !match[4]) {
      throw new Error("Invalid encrypted credential envelope format.");
    }

    const keyVersion = Number.parseInt(match[1], 10);
    const key = this.keys.get(keyVersion);
    if (!key) {
      throw new Error(`No master key available for key version ${keyVersion}.`);
    }

    const iv = Buffer.from(match[2], "base64url");
    const tag = Buffer.from(match[3], "base64url");
    const ciphertext = Buffer.from(match[4], "base64url");
    if (iv.length !== 12 || tag.length !== 16) {
      throw new Error("Malformed AES-256-GCM IV or authentication tag length.");
    }

    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    decipher.setAAD(buildAad(context));
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString("utf8");
  }

  reEncrypt(
    envelope: string,
    context: CredentialEncryptionContext,
    options?: { force?: boolean }
  ): EncryptedCredentialPayload & { rotated: boolean } {
    const match = ENVELOPE_RE.exec(envelope);
    if (!match?.[1]) {
      throw new Error("Invalid encrypted credential envelope format.");
    }
    const existingVersion = Number.parseInt(match[1], 10);
    const plaintext = this.decrypt(envelope, context);

    if (existingVersion === this.activeKeyVersion && !options?.force) {
      return {
        encryptedSecret: envelope,
        encryptionVersion: 1,
        keyVersion: existingVersion,
        keyFingerprint: computeSecretFingerprint(plaintext),
        rotated: false,
      };
    }

    const encrypted = this.encrypt(plaintext, context);
    return {
      ...encrypted,
      rotated: true,
    };
  }
}
