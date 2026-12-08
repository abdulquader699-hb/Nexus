import { and, eq } from "drizzle-orm";
import { providerCredentials, withWorkspaceScope, type NexusDatabase } from "@nexus/db";
import type { CredentialCipher } from "@nexus/security";
import type { ProviderKey } from "@nexus/shared-types";
import { GatewayError } from "./types.js";

/**
 * Strips any decrypted secrets or sensitive header patterns from error strings
 * before logging, persisting to PostgreSQL, or surfacing to callers.
 */
export function sanitizeGatewayErrorMessage(
  message: string,
  secretFragments: ReadonlyArray<string | undefined | null> = []
): string {
  let clean = message;
  for (const secret of secretFragments) {
    if (secret && secret.length >= 4 && clean.includes(secret)) {
      clean = clean.split(secret).join("[REDACTED]");
    }
  }
  clean = clean
    .replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]")
    .replace(/(x-goog-api-key[=:\s]+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]")
    .replace(/(api[_-]?key[=:\s]+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]");
  return clean.slice(0, 1000);
}

/**
 * Resolves and decrypts a workspace-owned provider credential on demand inside
 * a short-lived server transaction. Validates workspace ownership, credential
 * enablement, and exact AAD binding (${workspaceId}:${credentialId}:${providerKey}).
 */
export async function resolveDecryptedCredentialForCall(
  db: NexusDatabase,
  cipher: CredentialCipher | null,
  params: {
    workspaceId: string;
    userId: string;
    credentialId: string;
    expectedProviderKey: ProviderKey;
  }
): Promise<{
  apiKey: string | undefined;
  baseUrl: string | null;
}> {
  const row = await withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId }) => {
      const [found] = await tx
        .select({
          id: providerCredentials.id,
          providerKey: providerCredentials.providerKey,
          baseUrl: providerCredentials.baseUrl,
          encryptedSecret: providerCredentials.encryptedSecret,
          isEnabled: providerCredentials.isEnabled,
        })
        .from(providerCredentials)
        .where(
          and(
            eq(providerCredentials.workspaceId, workspaceId),
            eq(providerCredentials.id, params.credentialId)
          )
        )
        .limit(1);
      return found ?? null;
    }
  );

  if (!row) {
    throw new GatewayError({
      code: "CREDENTIAL_NOT_FOUND",
      errorClass: "auth_error",
      httpStatus: 403,
      providerKey: params.expectedProviderKey,
      message: "Provider credential does not exist in the authorized workspace.",
    });
  }

  if (row.providerKey !== params.expectedProviderKey) {
    throw new GatewayError({
      code: "CREDENTIAL_PROVIDER_MISMATCH",
      errorClass: "policy_denied",
      httpStatus: 400,
      providerKey: params.expectedProviderKey,
      message: "Credential provider mismatch.",
    });
  }

  if (!row.isEnabled) {
    throw new GatewayError({
      code: "CREDENTIAL_DISABLED",
      errorClass: "auth_error",
      httpStatus: 403,
      providerKey: params.expectedProviderKey,
      message: "Provider credential is disabled by workspace policy.",
    });
  }

  if (!row.encryptedSecret) {
    // Local Ollama or no-key local/custom setups may legitimately omit a stored secret;
    // cloud adapters enforcing requireApiKey will reject missing apiKey themselves.
    return { apiKey: undefined, baseUrl: row.baseUrl };
  }

  if (!cipher) {
    throw new GatewayError({
      code: "MASTER_KEY_UNCONFIGURED",
      errorClass: "auth_error",
      httpStatus: 500,
      providerKey: params.expectedProviderKey,
      message: "Master key ring is unavailable for credential decryption.",
    });
  }

  try {
    const apiKey = cipher.decrypt(row.encryptedSecret, {
      workspaceId: params.workspaceId,
      credentialId: row.id,
      providerKey: row.providerKey,
    });
    return { apiKey, baseUrl: row.baseUrl };
  } catch (err) {
    throw new GatewayError({
      code: "CREDENTIAL_DECRYPT_FAILED",
      errorClass: "auth_error",
      httpStatus: 500,
      providerKey: params.expectedProviderKey,
      message: "Failed to decrypt provider credential under workspace AAD context.",
      cause: err,
    });
  }
}
