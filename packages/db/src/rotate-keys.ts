import { and, eq, isNotNull, ne } from "drizzle-orm";
import type { CredentialCipher } from "@nexus/security";
import type { NexusDatabase } from "./client.js";
import { providerCredentials } from "./intelligence-schema.js";

export interface KeyRotationSummary {
  scanned: number;
  rotated: number;
  skipped: number;
}

/**
 * Rotates encrypted_secret rows from older key versions to cipher.currentKeyVersion
 * inside a transaction while preserving each row's exact AAD binding.
 */
export async function rotateCredentialMasterKeys(
  db: NexusDatabase,
  cipher: CredentialCipher,
  options?: { workspaceId?: string; force?: boolean }
): Promise<KeyRotationSummary> {
  return db.transaction(async (tx) => {
    const versionFilter = options?.force
      ? isNotNull(providerCredentials.encryptedSecret)
      : ne(providerCredentials.keyVersion, cipher.currentKeyVersion);
    const whereClause = options?.workspaceId
      ? and(eq(providerCredentials.workspaceId, options.workspaceId), versionFilter)
      : versionFilter;

    const rows = await tx
      .select({
        id: providerCredentials.id,
        workspaceId: providerCredentials.workspaceId,
        providerKey: providerCredentials.providerKey,
        encryptedSecret: providerCredentials.encryptedSecret,
        keyVersion: providerCredentials.keyVersion,
      })
      .from(providerCredentials)
      .where(whereClause);

    let rotated = 0;
    let skipped = 0;

    for (const row of rows) {
      if (!row.encryptedSecret) {
        skipped += 1;
        continue;
      }

      const result = cipher.reEncrypt(
        row.encryptedSecret,
        {
          workspaceId: row.workspaceId,
          credentialId: row.id,
          providerKey: row.providerKey,
        },
        { force: options?.force }
      );

      if (!result.rotated) {
        skipped += 1;
        continue;
      }

      await tx
        .update(providerCredentials)
        .set({
          encryptedSecret: result.encryptedSecret,
          encryptionVersion: result.encryptionVersion,
          keyVersion: result.keyVersion,
          keyFingerprint: result.keyFingerprint,
          updatedAt: new Date(),
        })
        .where(eq(providerCredentials.id, row.id));

      rotated += 1;
    }

    return {
      scanned: rows.length,
      rotated,
      skipped,
    };
  });
}
