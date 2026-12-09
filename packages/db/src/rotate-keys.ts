import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { CredentialCipher } from "@nexus/security";
import type { NexusDatabase } from "./client.js";
import { providerCredentials } from "./intelligence-schema.js";
import { workspaceMembers } from "./schema.js";

export interface KeyRotationSummary {
  scanned: number;
  rotated: number;
  skipped: number;
}

/**
 * Rotates encrypted_secret rows from older key versions to cipher.currentKeyVersion
 * inside parameterized tenant-scoped transactions so execution succeeds under
 * the NOBYPASSRLS runtime role (`nexus_app`) across workspaces and personal credentials
 * while preserving each row's exact AAD binding.
 */
export async function rotateCredentialMasterKeys(
  db: NexusDatabase,
  cipher: CredentialCipher,
  options?: { workspaceId?: string; workspaceIds?: string[]; userId?: string; force?: boolean }
): Promise<KeyRotationSummary> {
  const scopes: Array<{ workspaceId: string; userId: string }> =
    options?.workspaceId && options?.userId
      ? [{ workspaceId: options.workspaceId, userId: options.userId }]
      : await db
          .select({
            workspaceId: workspaceMembers.workspaceId,
            userId: workspaceMembers.userId,
          })
          .from(workspaceMembers)
          .where(
            options?.workspaceIds && options.workspaceIds.length > 0
              ? inArray(workspaceMembers.workspaceId, options.workspaceIds)
              : options?.workspaceId
                ? eq(workspaceMembers.workspaceId, options.workspaceId)
                : undefined
          );

  const seenCredentialIds = new Set<string>();
  let scanned = 0;
  let rotated = 0;
  let skipped = 0;

  for (const scope of scopes) {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT
          set_config('app.current_workspace_id', ${scope.workspaceId}, true),
          set_config('app.current_user_id', ${scope.userId}, true)`
      );

      const versionFilter = options?.force
        ? isNotNull(providerCredentials.encryptedSecret)
        : ne(providerCredentials.keyVersion, cipher.currentKeyVersion);

      const rows = await tx
        .select({
          id: providerCredentials.id,
          workspaceId: providerCredentials.workspaceId,
          providerKey: providerCredentials.providerKey,
          encryptedSecret: providerCredentials.encryptedSecret,
          keyVersion: providerCredentials.keyVersion,
        })
        .from(providerCredentials)
        .where(and(eq(providerCredentials.workspaceId, scope.workspaceId), versionFilter));

      for (const row of rows) {
        if (seenCredentialIds.has(row.id)) {
          continue;
        }
        seenCredentialIds.add(row.id);
        scanned += 1;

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
          .where(
            and(
              eq(providerCredentials.workspaceId, row.workspaceId),
              eq(providerCredentials.id, row.id)
            )
          );

        rotated += 1;
      }
    });
  }

  return {
    scanned,
    rotated,
    skipped,
  };
}
