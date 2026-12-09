import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activeStreamSlots,
  chatIdempotencyRecords,
  conversations,
  createDbClient,
  createDbPool,
  createWorkspaceWithDefaults,
  messages,
  providerCredentials,
  runMigrations,
  user,
  withWorkspaceScope,
  workspaceMembers,
  workspaceModelCapabilityEvidence,
  workspaceModels,
  type NexusDatabase,
} from "@nexus/db";
import { CredentialCipher } from "@nexus/security";
import {
  beginIdempotentExecution,
  computeGatewayPayloadHash,
  GatewayIdempotencyConflictError,
  GatewayIdempotencyFailedError,
  GatewayIdempotencyInProgressError,
  ProviderGateway,
  type GatewayStreamEvent,
} from "./index.js";

function loadRootEnv(): void {
  const envPath = resolve(import.meta.dirname, "../../../.env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = trimmed.slice(0, eqIdx).trim();
    const v = trimmed.slice(eqIdx + 1).trim();
    if (!(k in process.env)) process.env[k] = v;
  }
}

loadRootEnv();

describe("ProviderGateway PG 17 Idempotency, Concurrency Race & Crash Recovery", () => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error("DATABASE_URL must be configured to run PG 17 idempotency tests.");
  }

  let pool: ReturnType<typeof createDbPool>;
  let db: NexusDatabase;
  let adminPool: ReturnType<typeof createDbPool>;
  let adminDb: NexusDatabase;

  const masterKey = randomBytes(32);
  const cipher = new CredentialCipher({ activeKeyVersion: 1, keys: { 1: masterKey } });

  const ownerId = `idemp_owner_${randomUUID().slice(0, 8)}`;
  const otherMemberId = `idemp_other_${randomUUID().slice(0, 8)}`;
  let wsId = "";
  let convId = "";
  let modelId = "";

  beforeAll(async () => {
    await runMigrations(dbUrl);
    adminPool = createDbPool(dbUrl);
    adminDb = createDbClient(adminPool);
    pool = createDbPool(dbUrl, { role: "nexus_app", max: 10 });
    db = createDbClient(pool);

    for (const [id, name] of [
      [ownerId, "Idemp Owner"],
      [otherMemberId, "Idemp Other"],
    ] as const) {
      await adminDb.insert(user).values({
        id,
        name,
        email: `${id}@example.test`,
        emailVerified: true,
      });
    }

    const ws = await createWorkspaceWithDefaults(db, {
      name: `Idemp WS ${randomUUID().slice(0, 6)}`,
      ownerUserId: ownerId,
    });
    wsId = ws.id;

    await adminDb.insert(workspaceMembers).values({
      workspaceId: wsId,
      userId: otherMemberId,
      role: "member",
    });

    await withWorkspaceScope(
      db,
      { workspaceId: wsId, userId: ownerId, minimumRole: "admin" },
      async ({ tx }) => {
        const [conv] = await tx
          .insert(conversations)
          .values({ workspaceId: wsId, createdByUserId: ownerId, title: "Idemp Test Conv" })
          .returning({ id: conversations.id });
        convId = conv!.id;

        const credId = randomUUID();
        const enc = cipher.encrypt("idemp-test-secret", {
          workspaceId: wsId,
          credentialId: credId,
          providerKey: "test_adapter",
        });
        await tx.insert(providerCredentials).values({
          id: credId,
          workspaceId: wsId,
          createdByUserId: ownerId,
          providerKey: "test_adapter",
          nickname: "Idemp Cred",
          encryptedSecret: enc.encryptedSecret,
          keyVersion: 1,
          keyFingerprint: enc.keyFingerprint,
          isEnabled: true,
        });

        modelId = randomUUID();
        await tx.insert(workspaceModels).values({
          id: modelId,
          workspaceId: wsId,
          credentialId: credId,
          providerKey: "test_adapter",
          externalModelId: "idemp-model",
          displayName: "Idemp Model",
          availabilityState: "verified",
        });

        await tx.insert(workspaceModelCapabilityEvidence).values({
          workspaceId: wsId,
          workspaceModelId: modelId,
          capability: "streaming",
          state: "supported",
          verificationMethod: "live_probe",
          evidenceSummary: "Verified in idempotency tests",
          verifiedAt: new Date(),
        });
      }
    );
  });

  afterAll(async () => {
    await pool.end();
    await adminPool.end();
  });

  it("coalesces two simultaneous identical requests to one provider execution without duplicate calls", async () => {
    const gateway = new ProviderGateway({ db, cipher, sleep: async () => undefined });
    const clientRequestId = randomUUID();
    let providerCalls = 0;

    const req = {
      workspaceId: wsId,
      userId: ownerId,
      conversationId: convId,
      clientRequestId,
      selectedModelId: modelId,
      routerMode: "manual" as const,
      idempotencyPolicy: { waitForInProgressMs: 2_000, pollIntervalMs: 10 },
      messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "Concurrent burst" }] }],
      testFixtureResolver: () => {
        providerCalls += 1;
        return { scenario: "success" as const, responseText: "Single execution", delayMs: 60 };
      },
    };

    const [resA, resB] = await Promise.all([gateway.complete(req), gateway.complete(req)]);

    expect(providerCalls).toBe(1);
    const reusedFlags = [Boolean(resA.idempotencyReused), Boolean(resB.idempotencyReused)].sort();
    expect(reusedFlags).toEqual([false, true]);
  });

  it("returns 409 IDEMPOTENCY_CONFLICT for different payload and distinct 202 IDEMPOTENCY_IN_PROGRESS while processing", async () => {
    const gateway = new ProviderGateway({ db, cipher, sleep: async () => undefined });
    const clientRequestId = randomUUID();
    let providerCalls = 0;

    // Hold stream open after first token so status remains cleanly "in_progress"
    const activeStream = gateway.stream({
      workspaceId: wsId,
      userId: ownerId,
      conversationId: convId,
      clientRequestId,
      selectedModelId: modelId,
      routerMode: "manual",
      messages: [{ role: "user", parts: [{ type: "text", text: "Long in-flight turn" }] }],
      testFixtureResolver: () => {
        providerCalls += 1;
        return { scenario: "success", streamChunks: ["part-1", "part-2"], delayMs: 50 };
      },
    });
    const iter = activeStream[Symbol.asyncIterator]();
    const ev1 = await iter.next();
    expect(ev1.value?.type).toBe("stream_start");
    expect(providerCalls).toBe(1);

    // 1. Different payload with same key -> 409 IDEMPOTENCY_CONFLICT (never IDEMPOTENCY_IN_PROGRESS)
    await expect(
      gateway.complete({
        workspaceId: wsId,
        userId: ownerId,
        conversationId: convId,
        clientRequestId,
        selectedModelId: modelId,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "Tampered different message" }] }],
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "IDEMPOTENCY_CONFLICT",
    });

    // 2. Identical payload while active -> documented non-conflict 202 IDEMPOTENCY_IN_PROGRESS
    await expect(
      gateway.complete({
        workspaceId: wsId,
        userId: ownerId,
        conversationId: convId,
        clientRequestId,
        selectedModelId: modelId,
        routerMode: "manual",
        idempotencyPolicy: { waitForInProgressMs: 0 },
        messages: [{ role: "user", parts: [{ type: "text", text: "Long in-flight turn" }] }],
      })
    ).rejects.toBeInstanceOf(GatewayIdempotencyInProgressError);

    expect(providerCalls).toBe(1);

    // Drain active stream cleanly to completion
    const tail: GatewayStreamEvent[] = [];
    for (let next = await iter.next(); !next.done; next = await iter.next()) {
      tail.push(next.value);
    }
    expect(tail[tail.length - 1]).toMatchObject({
      type: "stream_end",
      terminalStatus: "completed",
    });

    // Link stored message snapshot and verify replay after completion triggers 0 provider calls
    const assistantMsgId = randomUUID();
    await withWorkspaceScope(
      db,
      { workspaceId: wsId, userId: ownerId, minimumRole: "member" },
      async ({ tx }) => {
        await tx.insert(messages).values({
          id: assistantMsgId,
          workspaceId: wsId,
          conversationId: convId,
          role: "assistant",
          status: "completed",
          content: "part-1part-2",
          modelUsed: "idemp-model",
          providerUsed: "test_adapter",
          routeReason: "manual",
        });
        await tx
          .update(chatIdempotencyRecords)
          .set({ assistantMessageId: assistantMsgId })
          .where(
            and(
              eq(chatIdempotencyRecords.workspaceId, wsId),
              eq(chatIdempotencyRecords.conversationId, convId),
              eq(chatIdempotencyRecords.clientRequestId, clientRequestId)
            )
          );
      }
    );

    const replay = await gateway.complete({
      workspaceId: wsId,
      userId: ownerId,
      conversationId: convId,
      clientRequestId,
      selectedModelId: modelId,
      routerMode: "manual",
      messages: [{ role: "user", parts: [{ type: "text", text: "Long in-flight turn" }] }],
      testFixtureResolver: () => {
        providerCalls += 1;
        return { scenario: "success", responseText: "Should never run" };
      },
    });
    expect(replay.idempotencyReused).toBe(true);
    expect(replay.content).toBe("part-1part-2");
    expect(providerCalls).toBe(1);
  });

  it("enforces documented failed-key and interruption recovery without accidental duplicate provider execution", async () => {
    const gateway = new ProviderGateway({
      db,
      cipher,
      sleep: async () => undefined,
      retryPolicy: { maxAttemptsPerCandidate: 1 },
    });

    // A. Provider failure finalizes status='failed'; duplicate same-key call does not silently re-run
    const failKey = randomUUID();
    let callsA = 0;
    const failReq = {
      workspaceId: wsId,
      userId: ownerId,
      conversationId: convId,
      clientRequestId: failKey,
      selectedModelId: modelId,
      routerMode: "manual" as const,
      messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "Trigger provider fail" }] }],
      testFixtureResolver: () => {
        callsA += 1;
        return { scenario: "provider_5xx" as const };
      },
    };

    await expect(gateway.complete(failReq)).rejects.toMatchObject({ errorClass: "provider_outage" });
    expect(callsA).toBe(1);

    await expect(gateway.complete(failReq)).rejects.toBeInstanceOf(GatewayIdempotencyFailedError);
    expect(callsA).toBe(1); // NEVER re-executed by accident!

    // Explicit opt-in recovery on same failed key succeeds cleanly once
    const recovered = await gateway.complete({
      ...failReq,
      idempotencyPolicy: { allowFailedKeyRecovery: true },
      testFixtureResolver: () => {
        callsA += 1;
        return { scenario: "success", responseText: "Recovered explicitly" };
      },
    });
    expect(callsA).toBe(2);
    expect(recovered.content).toBe("Recovered explicitly");

    // B. Mid-stream interruption records status='interrupted' and refuses silent duplicate execution
    const interruptKey = randomUUID();
    let callsB = 0;
    const interruptedEvents: GatewayStreamEvent[] = [];
    for await (const ev of gateway.stream({
      workspaceId: wsId,
      userId: ownerId,
      conversationId: convId,
      clientRequestId: interruptKey,
      selectedModelId: modelId,
      routerMode: "manual",
      messages: [{ role: "user", parts: [{ type: "text", text: "Interrupt turn" }] }],
      testFixtureResolver: () => {
        callsB += 1;
        return { scenario: "mid_stream_failure", streamChunks: ["partial-x"] };
      },
    })) {
      interruptedEvents.push(ev);
    }
    expect(callsB).toBe(1);
    expect(interruptedEvents[interruptedEvents.length - 1]).toMatchObject({
      type: "stream_end",
      terminalStatus: "interrupted",
    });

    await expect(
      gateway.complete({
        workspaceId: wsId,
        userId: ownerId,
        conversationId: convId,
        clientRequestId: interruptKey,
        selectedModelId: modelId,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "Interrupt turn" }] }],
      })
    ).rejects.toMatchObject({
      code: "IDEMPOTENCY_PREVIOUSLY_FAILED",
      previousStatus: "interrupted",
    });
    expect(callsB).toBe(1);

    // C. Crash recovery: stale orphaned 'in_progress' record without live active_stream_slots is recovered cleanly;
    // active slot protects non-crashed long executions.
    const crashKey = randomUUID();
    const crashMessages = [{ role: "user" as const, parts: [{ type: "text" as const, text: "Crash recovery msg" }] }];
    const crashHash = computeGatewayPayloadHash({
      conversationId: convId,
      selectedModelId: modelId,
      routerMode: "manual",
      messages: crashMessages,
    });

    const protectedSlotId = randomUUID();
    await withWorkspaceScope(
      db,
      { workspaceId: wsId, userId: ownerId, minimumRole: "member" },
      async ({ tx }) => {
        await tx.insert(chatIdempotencyRecords).values({
          workspaceId: wsId,
          conversationId: convId,
          userId: ownerId,
          clientRequestId: crashKey,
          payloadHash: crashHash,
          status: "in_progress",
          streamSlotId: protectedSlotId,
          updatedAt: new Date(Date.now() - 300_000), // 5 minutes stale
        });
        await tx.insert(activeStreamSlots).values({
          id: protectedSlotId,
          workspaceId: wsId,
          userId: ownerId,
          conversationId: convId,
          expiresAt: new Date(Date.now() + 60_000), // Own active lease protects it!
        });
      }
    );

    const protectedResult = await beginIdempotentExecution(db, {
      workspaceId: wsId,
      userId: ownerId,
      conversationId: convId,
      clientRequestId: crashKey,
      payloadHash: crashHash,
      staleInProgressMs: 60_000,
    });
    expect(protectedResult.kind).toBe("in_progress");

    // P0-09: Once own slot is gone, a sibling request's active slot in the SAME conversation must NOT block crash recovery
    const siblingSlotId = randomUUID();
    await withWorkspaceScope(
      db,
      { workspaceId: wsId, userId: ownerId, minimumRole: "member" },
      async ({ tx }) => {
        await tx
          .delete(activeStreamSlots)
          .where(eq(activeStreamSlots.id, protectedSlotId));
        await tx.insert(activeStreamSlots).values({
          id: siblingSlotId,
          workspaceId: wsId,
          userId: ownerId,
          conversationId: convId,
          expiresAt: new Date(Date.now() + 60_000),
        });
      }
    );

    let callsCrash = 0;
    const crashedRecovered = await gateway.complete({
      workspaceId: wsId,
      userId: ownerId,
      conversationId: convId,
      clientRequestId: crashKey,
      selectedModelId: modelId,
      routerMode: "manual",
      idempotencyPolicy: { staleInProgressMs: 60_000 },
      messages: crashMessages,
      testFixtureResolver: () => {
        callsCrash += 1;
        return { scenario: "success", responseText: "Recovered after crash" };
      },
    });
    expect(callsCrash).toBe(1);
    expect(crashedRecovered.content).toBe("Recovered after crash");

    await withWorkspaceScope(
      db,
      { workspaceId: wsId, userId: ownerId, minimumRole: "member" },
      async ({ tx }) => {
        await tx.delete(activeStreamSlots).where(eq(activeStreamSlots.id, siblingSlotId));
      }
    );

    // Cross-user private conversation protection prevents another workspace member from touching convId idempotency
    await expect(
      beginIdempotentExecution(db, {
        workspaceId: wsId,
        userId: otherMemberId,
        conversationId: convId,
        clientRequestId: crashKey,
        payloadHash: crashHash,
      })
    ).rejects.toMatchObject({ code: "CONVERSATION_NOT_FOUND" });

    // Confirm mismatched class exists cleanly
    expect(new GatewayIdempotencyConflictError("x").code).toBe("IDEMPOTENCY_CONFLICT");
  });
});
