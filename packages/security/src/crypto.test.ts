import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CredentialCipher, loadMasterKeyRingFromEnv } from "./crypto.js";

describe("CredentialCipher AES-256-GCM + AAD + Key Rotation", () => {
  const key1 = randomBytes(32);
  const key2 = randomBytes(32);
  const ctxA = {
    workspaceId: "11111111-1111-4111-8111-111111111111",
    credentialId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    providerKey: "nvidia",
  };

  it("encrypts and decrypts with exact AAD binding and rejects any AAD tampering", () => {
    const cipher = new CredentialCipher({ activeKeyVersion: 1, keys: { 1: key1 } });
    const encrypted = cipher.encrypt("nvapi-test-secret-1234", ctxA);

    expect(encrypted.encryptedSecret).toMatch(/^enc:v1:k1:/);
    expect(encrypted.keyVersion).toBe(1);
    expect(encrypted.keyFingerprint).toContain("...1234");
    expect(encrypted.keyFingerprint).not.toContain("nvapi-test-secret");

    expect(cipher.decrypt(encrypted.encryptedSecret, ctxA)).toBe("nvapi-test-secret-1234");

    // Cross-workspace ciphertext substitution must fail AAD authentication
    expect(() =>
      cipher.decrypt(encrypted.encryptedSecret, {
        ...ctxA,
        workspaceId: "22222222-2222-4222-8222-222222222222",
      })
    ).toThrow();

    // Cross-credential substitution must fail
    expect(() =>
      cipher.decrypt(encrypted.encryptedSecret, {
        ...ctxA,
        credentialId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      })
    ).toThrow();

    // Provider swap must fail
    expect(() =>
      cipher.decrypt(encrypted.encryptedSecret, {
        ...ctxA,
        providerKey: "gemini",
      })
    ).toThrow();
  });

  it("supports key-ring decryption of k1 and zero-downtime rotation to k2", () => {
    const cipherV1 = new CredentialCipher({ activeKeyVersion: 1, keys: { 1: key1 } });
    const oldPayload = cipherV1.encrypt("AIzaSyTestGeminiKey9876", ctxA);

    const cipherV2 = new CredentialCipher({
      activeKeyVersion: 2,
      keys: { 1: key1, 2: key2 },
    });

    // Old k1 ciphertext remains readable
    expect(cipherV2.decrypt(oldPayload.encryptedSecret, ctxA)).toBe("AIzaSyTestGeminiKey9876");

    // Re-encrypt rotates to k2 while preserving exact plaintext
    const rotated = cipherV2.reEncrypt(oldPayload.encryptedSecret, ctxA);
    expect(rotated.rotated).toBe(true);
    expect(rotated.keyVersion).toBe(2);
    expect(rotated.encryptedSecret).toMatch(/^enc:v1:k2:/);

    // Once k1 is retired, k2-only key ring still decrypts rotated ciphertext
    const cipherV2Only = new CredentialCipher({ activeKeyVersion: 2, keys: { 2: key2 } });
    expect(cipherV2Only.decrypt(rotated.encryptedSecret, ctxA)).toBe("AIzaSyTestGeminiKey9876");
  });

  it("loads key ring safely from environment variables", () => {
    const ring = loadMasterKeyRingFromEnv({
      NEXUS_ACTIVE_KEY_VERSION: "2",
      NEXUS_MASTER_KEY: key2.toString("hex"),
      NEXUS_MASTER_KEYS_JSON: JSON.stringify({ "1": key1.toString("hex") }),
    });
    expect(ring.activeKeyVersion).toBe(2);
    expect(ring.keys[1]).toEqual(key1);
    expect(ring.keys[2]).toEqual(key2);
  });
});
