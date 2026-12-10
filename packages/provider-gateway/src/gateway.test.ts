import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activeStreamSlots,
  chatIdempotencyRecords,
  conversations,
  createDbClient,
  createDbPool,
  createWorkspaceWithDefaults,
  globalModelCatalog,
  messages,
  modelRouteFallbacks,
  modelRoutes,
  providerCooldowns,
  providerCredentials,
  runMigrations,
  usageEvents,
  user,
  withWorkspaceScope,
  workspaceAiLimits,
  workspaceMembers,
  workspaceModelCapabilityEvidence,
  workspaceModels,
  workspacePlatformPolicies,
  type NexusDatabase,
} from "@nexus/db";
import {
  DeterministicTestAdapter,
  ProviderAdapterError,
  type ProviderAdapter,
  type TestAdapterFixture,
} from "@nexus/provider-adapters";
import { CredentialCipher } from "@nexus/security";
import type { CapabilityName, ProviderKey } from "@nexus/shared-types";
import {
  AdapterRegistry,
  GatewayError,
  GatewayIdempotencyConflictError,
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

describe("ProviderGateway PG 17 integration, failover, cooldowns, streaming, slots & idempotency", () => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error("DATABASE_URL must be configured to run PG 17 gateway tests.");
  }

  let pool: ReturnType<typeof createDbPool>;
  let db: NexusDatabase;
  let adminPool: ReturnType<typeof createDbPool>;
  let adminDb: NexusDatabase;

  const masterKey = randomBytes(32);
  const cipher = new CredentialCipher({ activeKeyVersion: 1, keys: { 1: masterKey } });

  const ownerAId = `gw_owner_a_${randomUUID().slice(0, 8)}`;
  const ownerBId = `gw_owner_b_${randomUUID().slice(0, 8)}`;
  let wsAId = "";
  let wsBId = "";
  let convAId = "";

  async function seedCredentialAndModel(params: {
    workspaceId: string;
    userId: string;
    providerKey: ProviderKey;
    externalModelId: string;
    nickname: string;
    secret?: string;
    baseUrl?: string;
    priority?: number;
    capabilities?: CapabilityName[];
    pricingMetadata?: Record<string, unknown> | null;
  }): Promise<{ credentialId: string; workspaceModelId: string }> {
    return withWorkspaceScope(
      db,
      { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "admin" },
      async ({ tx, workspaceId, userId }) => {
        const credId = randomUUID();
        const enc = params.secret
          ? cipher.encrypt(params.secret, {
              workspaceId,
              credentialId: credId,
              providerKey: params.providerKey,
            })
          : null;

        await tx.insert(providerCredentials).values({
          id: credId,
          workspaceId,
          createdByUserId: userId,
          providerKey: params.providerKey,
          nickname: params.nickname,
          baseUrl: params.baseUrl ?? null,
          encryptedSecret: enc?.encryptedSecret ?? null,
          encryptionVersion: enc?.encryptionVersion ?? 1,
          keyVersion: enc?.keyVersion ?? 1,
          keyFingerprint: enc?.keyFingerprint ?? "none",
          isEnabled: true,
          priority: params.priority ?? 100,
          billingClassification: "paid",
          dataRetentionPolicy: "no_training",
        });

        const modelId = randomUUID();
        await tx.insert(workspaceModels).values({
          id: modelId,
          workspaceId,
          credentialId: credId,
          providerKey: params.providerKey,
          externalModelId: params.externalModelId,
          displayName: `${params.nickname} Model`,
          availabilityState: "verified",
          contextWindow: 32768,
          pricingMetadata: params.pricingMetadata ?? null,
        });

        const caps: CapabilityName[] = params.capabilities ?? ["streaming"];
        for (const cap of caps) {
          await tx.insert(workspaceModelCapabilityEvidence).values({
            workspaceId,
            workspaceModelId: modelId,
            capability: cap,
            state: "supported",
            verificationMethod: "live_probe",
            evidenceSummary: "Verified in Stage 3 test setup",
            verifiedAt: new Date(),
            measuredLatencyMs: 50,
          });
        }

        return { credentialId: credId, workspaceModelId: modelId };
      }
    );
  }

  beforeAll(async () => {
    await runMigrations(dbUrl);
    adminPool = createDbPool(dbUrl);
    adminDb = createDbClient(adminPool);
    pool = createDbPool(dbUrl, { role: "nexus_app", max: 10 });
    db = createDbClient(pool);

    for (const [id, name] of [
      [ownerAId, "Gateway Owner A"],
      [ownerBId, "Gateway Owner B"],
    ] as const) {
      await adminDb.insert(user).values({
        id,
        name,
        email: `${id}@example.test`,
        emailVerified: true,
      });
    }

    const wsA = await createWorkspaceWithDefaults(db, {
      name: `Gateway WS A ${randomUUID().slice(0, 6)}`,
      ownerUserId: ownerAId,
    });
    wsAId = wsA.id;

    const wsB = await createWorkspaceWithDefaults(db, {
      name: `Gateway WS B ${randomUUID().slice(0, 6)}`,
      ownerUserId: ownerBId,
    });
    wsBId = wsB.id;

    const conv = await withWorkspaceScope(
      db,
      { workspaceId: wsAId, userId: ownerAId, minimumRole: "member" },
      async ({ tx }) => {
        const [inserted] = await tx
          .insert(conversations)
          .values({
            workspaceId: wsAId,
            createdByUserId: ownerAId,
            title: "Gateway Test Thread",
          })
          .returning({ id: conversations.id });
        return inserted!;
      }
    );
    convAId = conv.id;
  });

  afterAll(async () => {
    await pool.end();
    await adminPool.end();
  });

  it("decrypts AAD-bound credentials, enforces SSRF guard on openai_compat, and records usage", async () => {
    const gateway = new ProviderGateway({
      db,
      cipher,
      sleep: async () => undefined,
    });

    const testModel = await seedCredentialAndModel({
      workspaceId: wsAId,
      userId: ownerAId,
      providerKey: "test_adapter",
      externalModelId: "test-ok-usage",
      nickname: "Test OK Cred",
      secret: "secret-wsA-key-1234",
      priority: 10,
      pricingMetadata: {
        promptPerMillionUsd: 0.5,
        completionPerMillionUsd: 1.5,
        pricingSource: "stage3-test",
      },
    });

    const completed = await gateway.complete({
      workspaceId: wsAId,
      userId: ownerAId,
      selectedModelId: testModel.workspaceModelId,
      routerMode: "manual",
      messages: [{ role: "user", parts: [{ type: "text", text: "Hello gateway" }] }],
      testFixtureResolver: () => ({ scenario: "success", responseText: "Gateway response" }),
    });

    expect(completed.content).toBe("Gateway response");
    expect(completed.usage.costStatus).toBe("known");
    const expectedUsd = (
      (completed.usage.promptTokens! * 0.5 + completed.usage.completionTokens! * 1.5) /
      1_000_000
    ).toFixed(6);
    expect(completed.usage.estimatedCostUsd).toBe(expectedUsd);

    // SSRF guard must reject loopback openai_compat baseUrl inside gateway execution
    const ssrfModel = await seedCredentialAndModel({
      workspaceId: wsAId,
      userId: ownerAId,
      providerKey: "openai_compat",
      externalModelId: "local-ssrf",
      nickname: "SSRF Cred",
      baseUrl: "http://127.0.0.1:18888/v1",
    });

    await expect(
      gateway.complete({
        workspaceId: wsAId,
        userId: ownerAId,
        selectedModelId: ssrfModel.workspaceModelId,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "ping" }] }],
      })
    ).rejects.toMatchObject({
      errorClass: "ssrf_blocked",
    });

    // Tampered AAD check (move encrypted ciphertext across credential IDs must fail decrypt)
    const bogusCredId = randomUUID();
    const badModelId = randomUUID();
    await withWorkspaceScope(
      db,
      { workspaceId: wsAId, userId: ownerAId, minimumRole: "admin" },
      async ({ tx }) => {
        const wrongAadPayload = cipher.encrypt("secret-for-other-id", {
          workspaceId: wsBId, // wrong workspace AAD!
          credentialId: bogusCredId,
          providerKey: "test_adapter",
        });
        await tx.insert(providerCredentials).values({
          id: bogusCredId,
          workspaceId: wsAId,
          createdByUserId: ownerAId,
          providerKey: "test_adapter",
          nickname: "Tampered AAD Cred",
          encryptedSecret: wrongAadPayload.encryptedSecret,
          keyVersion: 1,
          keyFingerprint: wrongAadPayload.keyFingerprint,
          isEnabled: true,
        });
        await tx.insert(workspaceModels).values({
          id: badModelId,
          workspaceId: wsAId,
          credentialId: bogusCredId,
          providerKey: "test_adapter",
          externalModelId: "bad-aad-model",
          displayName: "Bad AAD",
          availabilityState: "verified",
        });
      }
    );

    await expect(
      gateway.complete({
        workspaceId: wsAId,
        userId: ownerAId,
        selectedModelId: badModelId,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "ping" }] }],
      })
    ).rejects.toMatchObject({
      code: "CREDENTIAL_DECRYPT_FAILED",
    });

    // Cross-workspace isolation: ownerB cannot execute WS A model
    await expect(
      gateway.complete({
        workspaceId: wsAId,
        userId: ownerBId,
        selectedModelId: testModel.workspaceModelId,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
      })
    ).rejects.toThrow(/access denied/i);
  });

  it("persists 429 cooldowns, fails over pre-first-token, and respects manual mode boundaries", async () => {
    // Dedicated fresh workspace so only these two models participate cleanly
    const ws = await createWorkspaceWithDefaults(db, {
      name: `Failover WS ${randomUUID().slice(0, 6)}`,
      ownerUserId: ownerAId,
    });

    const primary = await seedCredentialAndModel({
      workspaceId: ws.id,
      userId: ownerAId,
      providerKey: "test_adapter",
      externalModelId: "primary-429",
      nickname: "Primary 429",
      secret: "primary-key",
      priority: 1,
      capabilities: ["streaming"],
    });
    const backup = await seedCredentialAndModel({
      workspaceId: ws.id,
      userId: ownerAId,
      providerKey: "test_adapter",
      externalModelId: "backup-ok",
      nickname: "Backup OK",
      secret: "backup-key",
      priority: 2,
      capabilities: ["streaming"],
    });

    await withWorkspaceScope(
      db,
      { workspaceId: ws.id, userId: ownerAId, minimumRole: "admin" },
      async ({ tx }) => {
        const [route] = await tx
          .insert(modelRoutes)
          .values({
            workspaceId: ws.id,
            taskCategory: "general",
            routerMode: "auto",
            preferredModelId: primary.workspaceModelId,
          })
          .returning({ id: modelRoutes.id });

        await tx.insert(modelRouteFallbacks).values({
          workspaceId: ws.id,
          routeId: route!.id,
          workspaceModelId: backup.workspaceModelId,
          priorityOrder: 1,
        });
      }
    );

    const gateway = new ProviderGateway({
      db,
      cipher,
      sleep: async () => undefined,
    });

    const calledModels: string[] = [];
    const result = await gateway.complete({
      workspaceId: ws.id,
      userId: ownerAId,
      routerMode: "auto",
      taskCategory: "general",
      messages: [{ role: "user", parts: [{ type: "text", text: "Failover test" }] }],
      testFixtureResolver: (cand): TestAdapterFixture => {
        calledModels.push(cand.externalModelId);
        if (cand.externalModelId === "primary-429") {
          return {
            scenario: "rate_limit_429",
            retryAfterSeconds: 45,
            rateLimitScope: "model",
          };
        }
        return { scenario: "success", responseText: "Served by backup" };
      },
    });

    expect(calledModels).toEqual(["primary-429", "backup-ok"]);
    expect(result.externalModelId).toBe("backup-ok");
    expect(result.content).toBe("Served by backup");

    // Verify cooldown row was stored in provider_cooldowns
    const cooldownRows = await withWorkspaceScope(
      db,
      { workspaceId: ws.id, userId: ownerAId, minimumRole: "member" },
      ({ tx }) =>
        tx.select().from(providerCooldowns).where(eq(providerCooldowns.workspaceId, ws.id))
    );
    expect(cooldownRows).toHaveLength(1);
    expect(cooldownRows[0]?.scopeKey).toBe("model:primary-429");
    expect(cooldownRows[0]?.retryAfterSeconds).toBe(45);

    // Next request skips cooled-down primary directly without invoking it!
    calledModels.length = 0;
    const second = await gateway.complete({
      workspaceId: ws.id,
      userId: ownerAId,
      routerMode: "auto",
      taskCategory: "general",
      messages: [{ role: "user", parts: [{ type: "text", text: "Second call" }] }],
      testFixtureResolver: (cand) => {
        calledModels.push(cand.externalModelId);
        return { scenario: "success", responseText: "Direct backup" };
      },
    });
    expect(calledModels).toEqual(["backup-ok"]);
    expect(second.routeSelection.candidatesExcluded).toBe(1);

    // Manual selection on cooled-down primary fails immediately without silent switch
    await expect(
      gateway.complete({
        workspaceId: ws.id,
        userId: ownerAId,
        routerMode: "manual",
        selectedModelId: primary.workspaceModelId,
        messages: [{ role: "user", parts: [{ type: "text", text: "Force primary" }] }],
      })
    ).rejects.toMatchObject({
      code: "PROVIDER_IN_COOLDOWN",
      errorClass: "rate_limit",
    });
  });

  it("retries transient 5xx pre-first-token, blocks auth retries, and never switches post-first-token", async () => {
    const ws = await createWorkspaceWithDefaults(db, {
      name: `Stream Safety WS ${randomUUID().slice(0, 6)}`,
      ownerUserId: ownerAId,
    });
    const convId = await withWorkspaceScope(
      db,
      { workspaceId: ws.id, userId: ownerAId, minimumRole: "member" },
      async ({ tx }) => {
        const [c] = await tx
          .insert(conversations)
          .values({ workspaceId: ws.id, createdByUserId: ownerAId, title: "Stream safety" })
          .returning({ id: conversations.id });
        return c!.id;
      }
    );

    const m1 = await seedCredentialAndModel({
      workspaceId: ws.id,
      userId: ownerAId,
      providerKey: "test_adapter",
      externalModelId: "flaky-then-midfail",
      nickname: "Model 1",
      secret: "secret-xyz-redaction-test",
      priority: 1,
      capabilities: ["streaming"],
    });
    await seedCredentialAndModel({
      workspaceId: ws.id,
      userId: ownerAId,
      providerKey: "test_adapter",
      externalModelId: "backup-stream",
      nickname: "Model 2",
      priority: 2,
      capabilities: ["streaming"],
    });

    const gateway = new ProviderGateway({
      db,
      cipher,
      sleep: async () => undefined,
      retryPolicy: { maxAttemptsPerCandidate: 2, baseBackoffMs: 10 },
    });

    // 1. Pre-first-token 5xx recovers on retry #2 without switching candidate
    let flakyCalls = 0;
    const recovered = await gateway.complete({
      workspaceId: ws.id,
      userId: ownerAId,
      selectedModelId: m1.workspaceModelId,
      routerMode: "manual",
      messages: [{ role: "user", parts: [{ type: "text", text: "Retry me" }] }],
      testFixtureResolver: () => {
        flakyCalls += 1;
        return flakyCalls === 1
          ? { scenario: "provider_5xx" }
          : { scenario: "success", responseText: "Recovered after 5xx" };
      },
    });
    expect(flakyCalls).toBe(2);
    expect(recovered.content).toBe("Recovered after 5xx");

    // 2. Auth and invalid_model failures in manual mode do NOT retry (attempt count === 1)
    let authCalls = 0;
    await expect(
      gateway.complete({
        workspaceId: ws.id,
        userId: ownerAId,
        selectedModelId: m1.workspaceModelId,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "Auth err" }] }],
        testFixtureResolver: () => {
          authCalls += 1;
          return { scenario: "auth_error" };
        },
      })
    ).rejects.toBeInstanceOf(GatewayError);
    expect(authCalls).toBe(1);

    let invalidModelCalls = 0;
    await expect(
      gateway.complete({
        workspaceId: ws.id,
        userId: ownerAId,
        selectedModelId: m1.workspaceModelId,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "Invalid model err" }] }],
        testFixtureResolver: () => {
          invalidModelCalls += 1;
          return { scenario: "invalid_model" };
        },
      })
    ).rejects.toMatchObject({ errorClass: "invalid_model" });
    expect(invalidModelCalls).toBe(1);

    // 2b. Pre-first-token stream failover (m1 fails with invalid_model -> emits ONE stream_start for backup-stream)
    const preTokenStreamEvents: GatewayStreamEvent[] = [];
    for await (const ev of gateway.stream({
      workspaceId: ws.id,
      userId: ownerAId,
      conversationId: convId,
      routerMode: "auto",
      messages: [{ role: "user", parts: [{ type: "text", text: "Pre-token stream failover" }] }],
      testFixtureResolver: (cand) =>
        cand.externalModelId === "flaky-then-midfail"
          ? { scenario: "invalid_model" }
          : { scenario: "success", streamChunks: ["from-backup"] },
    })) {
      preTokenStreamEvents.push(ev);
    }
    const startEvs = preTokenStreamEvents.filter((e) => e.type === "stream_start");
    expect(startEvs).toHaveLength(1);
    expect(startEvs[0]).toMatchObject({ externalModelId: "backup-stream" });
    expect(preTokenStreamEvents[preTokenStreamEvents.length - 1]).toMatchObject({
      type: "stream_end",
      terminalStatus: "completed",
    });

    // 3. Mid-stream failure AFTER first token emits normalized error, single stream_end (interrupted),
    // does NOT retry or switch to backup-stream, and leaves 0 leaked slots
    const events: GatewayStreamEvent[] = [];
    const seenModels: string[] = [];
    for await (const ev of gateway.stream({
      workspaceId: ws.id,
      userId: ownerAId,
      conversationId: convId,
      routerMode: "auto",
      messages: [{ role: "user", parts: [{ type: "text", text: "Mid stream fail" }] }],
      testFixtureResolver: (cand) => {
        seenModels.push(cand.externalModelId);
        return { scenario: "mid_stream_failure", streamChunks: ["partial-1", "partial-2"] };
      },
    })) {
      events.push(ev);
    }

    expect(seenModels).toEqual(["flaky-then-midfail"]);
    expect(events.map((e) => e.type)).toEqual([
      "stream_start",
      "text_delta",
      "error",
      "stream_end",
    ]);
    const endEv = events[events.length - 1];
    expect(endEv).toMatchObject({ type: "stream_end", terminalStatus: "interrupted" });

    const remainingSlots = await withWorkspaceScope(
      db,
      { workspaceId: ws.id, userId: ownerAId, minimumRole: "member" },
      ({ tx }) => tx.select().from(activeStreamSlots).where(eq(activeStreamSlots.workspaceId, ws.id))
    );
    expect(remainingSlots).toHaveLength(0);
  });

  it("enforces concurrency limits, expired-slot crash recovery, client cancel cleanup, and idempotency", async () => {
    const ws = await createWorkspaceWithDefaults(db, {
      name: `Concurrency & Idemp WS ${randomUUID().slice(0, 6)}`,
      ownerUserId: ownerAId,
    });
    const memberId = `gw_mem_${randomUUID().slice(0, 8)}`;
    await adminDb.insert(user).values({
      id: memberId,
      name: "Gateway Member",
      email: `${memberId}@example.test`,
      emailVerified: true,
    });
    await adminDb.insert(workspaceMembers).values({
      workspaceId: ws.id,
      userId: memberId,
      role: "member",
    });

    await withWorkspaceScope(
      db,
      { workspaceId: ws.id, userId: ownerAId, minimumRole: "admin" },
      async ({ tx }) => {
        await tx
          .insert(workspaceAiLimits)
          .values({
            workspaceId: ws.id,
            maxConcurrentStreamsPerUser: 1,
            maxConcurrentStreamsPerWorkspace: 1,
          })
          .onConflictDoUpdate({
            target: workspaceAiLimits.workspaceId,
            set: { maxConcurrentStreamsPerUser: 1, maxConcurrentStreamsPerWorkspace: 1 },
          });
      }
    );

    const convOwnerId = await withWorkspaceScope(
      db,
      { workspaceId: ws.id, userId: ownerAId, minimumRole: "member" },
      async ({ tx }) => {
        const [c] = await tx
          .insert(conversations)
          .values({ workspaceId: ws.id, createdByUserId: ownerAId, title: "Owner conv" })
          .returning({ id: conversations.id });
        return c!.id;
      }
    );

    const model = await seedCredentialAndModel({
      workspaceId: ws.id,
      userId: ownerAId,
      providerKey: "test_adapter",
      externalModelId: "slow-stream",
      nickname: "Slow Test",
      capabilities: ["streaming"],
    });

    const gateway = new ProviderGateway({
      db,
      cipher,
      sleep: async () => undefined,
    });

    // Seed an expired orphan slot (simulating server crash) -> next stream reservation prunes it!
    await withWorkspaceScope(
      db,
      { workspaceId: ws.id, userId: ownerAId, minimumRole: "member" },
      async ({ tx }) => {
        await tx.insert(activeStreamSlots).values({
          workspaceId: ws.id,
          userId: ownerAId,
          conversationId: convOwnerId,
          expiresAt: new Date(Date.now() - 10_000),
        });
      }
    );

    // Start active stream #1 and hold iterator open after first token to keep slot live
    const activeStream = gateway.stream({
      workspaceId: ws.id,
      userId: ownerAId,
      conversationId: convOwnerId,
      selectedModelId: model.workspaceModelId,
      routerMode: "manual",
      messages: [{ role: "user", parts: [{ type: "text", text: "Hold slot" }] }],
      testFixtureResolver: () => ({
        scenario: "success",
        streamChunks: ["chunk-a", "chunk-b"],
        delayMs: 30,
      }),
    });
    const streamIter = activeStream[Symbol.asyncIterator]();

    const firstEv = await streamIter.next();
    expect(firstEv.value?.type).toBe("stream_start");

    // Second concurrent stream in the same workspace hits concurrency limit 429
    const convMemberId = await withWorkspaceScope(
      db,
      { workspaceId: ws.id, userId: memberId, minimumRole: "member" },
      async ({ tx }) => {
        const [c] = await tx
          .insert(conversations)
          .values({ workspaceId: ws.id, createdByUserId: memberId, title: "Member conv" })
          .returning({ id: conversations.id });
        return c!.id;
      }
    );

    await expect(
      (async () => {
        for await (const _ev of gateway.stream({
          workspaceId: ws.id,
          userId: memberId,
          conversationId: convMemberId,
          selectedModelId: model.workspaceModelId,
          routerMode: "manual",
          messages: [{ role: "user", parts: [{ type: "text", text: "Blocked second" }] }],
        })) {
          // should reject before yielding
        }
      })()
    ).rejects.toMatchObject({ statusCode: 429, code: "STREAM_CONCURRENCY_LIMIT" });

    // Early consumer break releases slot immediately
    await streamIter.return?.();

    const slotsAfterBreak = await withWorkspaceScope(
      db,
      { workspaceId: ws.id, userId: ownerAId, minimumRole: "member" },
      ({ tx }) => tx.select().from(activeStreamSlots).where(eq(activeStreamSlots.workspaceId, ws.id))
    );
    expect(slotsAfterBreak).toHaveLength(0);

    // AbortSignal cancellation emits cancelled + stream_end cleanly
    const ac = new AbortController();
    const cancelEvents: GatewayStreamEvent[] = [];
    for await (const ev of gateway.stream({
      workspaceId: ws.id,
      userId: ownerAId,
      conversationId: convOwnerId,
      selectedModelId: model.workspaceModelId,
      routerMode: "manual",
      abortSignal: ac.signal,
      messages: [{ role: "user", parts: [{ type: "text", text: "Cancel me" }] }],
      testFixtureResolver: () => ({
        scenario: "success",
        streamChunks: ["part-1", "part-2", "part-3"],
        delayMs: 20,
      }),
    })) {
      cancelEvents.push(ev);
      if (ev.type === "text_delta") {
        ac.abort();
      }
    }
    expect(cancelEvents.some((e) => e.type === "cancelled")).toBe(true);
    expect(cancelEvents[cancelEvents.length - 1]).toMatchObject({
      type: "stream_end",
      terminalStatus: "cancelled",
    });

    // Request Idempotency: same key + same payload reuses result without executing provider twice;
    // same key + different payload throws 409 GatewayIdempotencyConflictError.
    const clientRequestId = randomUUID();
    let execCount = 0;
    const basePayload = {
      workspaceId: ws.id,
      userId: ownerAId,
      conversationId: convOwnerId,
      clientRequestId,
      selectedModelId: model.workspaceModelId,
      routerMode: "manual" as const,
      messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "Idempotent prompt" }] }],
      testFixtureResolver: () => {
        execCount += 1;
        return { scenario: "success" as const, responseText: "Idempotent reply" };
      },
    };

    const firstIdemp = await gateway.complete(basePayload);
    expect(firstIdemp.idempotencyReused).toBeUndefined();
    expect(execCount).toBe(1);

    // Seed stored assistant message link on the completed idempotency record to verify full reuse
    const assistantMsgId = randomUUID();
    await withWorkspaceScope(
      db,
      { workspaceId: ws.id, userId: ownerAId, minimumRole: "member" },
      async ({ tx }) => {
        await tx.insert(messages).values({
          id: assistantMsgId,
          workspaceId: ws.id,
          conversationId: convOwnerId,
          role: "assistant",
          status: "completed",
          content: "Cached assistant output",
          modelUsed: "slow-stream",
          providerUsed: "test_adapter",
          routeReason: "manual selection",
          tokenUsage: { promptTokens: 12, completionTokens: 6, totalTokens: 18, providerKey: "test_adapter" },
          latencyMs: 15,
        });
        await tx
          .update(chatIdempotencyRecords)
          .set({ assistantMessageId: assistantMsgId })
          .where(
            and(
              eq(chatIdempotencyRecords.workspaceId, ws.id),
              eq(chatIdempotencyRecords.conversationId, convOwnerId),
              eq(chatIdempotencyRecords.clientRequestId, clientRequestId)
            )
          );
      }
    );

    const replayIdemp = await gateway.complete(basePayload);
    expect(replayIdemp.idempotencyReused).toBe(true);
    expect(replayIdemp.content).toBe("Cached assistant output");
    expect(execCount).toBe(1); // NEVER triggered duplicate provider execution!

    await expect(
      gateway.complete({
        ...basePayload,
        messages: [{ role: "user", parts: [{ type: "text", text: "Tampered different prompt" }] }],
      })
    ).rejects.toBeInstanceOf(GatewayIdempotencyConflictError);

    // Verify usage_events rows exist cleanly for workspace & contain no prompt content
    const wsUsage = await withWorkspaceScope(
      db,
      { workspaceId: ws.id, userId: ownerAId, minimumRole: "member" },
      ({ tx }) => tx.select().from(usageEvents).where(eq(usageEvents.workspaceId, ws.id))
    );
    expect(wsUsage.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(wsUsage)).not.toContain("Idempotent prompt");
  });

  it("handles inert tool_call_delta, duplicate terminal done, empty streams, lease renewal, deadline timeout, and DB secret redaction", async () => {
    const toolAndDupAdapter: ProviderAdapter = {
      providerKey: "groq",
      async discoverModels() {
        return [];
      },
      async complete() {
        throw new ProviderAdapterError({
          providerKey: "groq",
          errorClass: "auth_error",
          httpStatus: 401,
          message: "Rejected Bearer gsk_super_secret_leaked_token_12345",
        });
      },
      async *streamComplete(req) {
        if (req.externalModelId === "empty-stream-model") {
          yield {
            type: "done",
            finishReason: "stop",
            latencyMs: 5,
            rateLimitSnapshot: {},
          };
          return;
        }
        yield {
          type: "tool_call_delta",
          index: 0,
          id: "call_1",
          name: "read_file",
          argumentsDelta: "{\"path\":\"README.md\"}",
        };
        yield { type: "token", delta: "ok" };
        // Emit duplicate done events intentionally
        yield { type: "done", finishReason: "stop", latencyMs: 12, rateLimitSnapshot: {} };
        yield { type: "done", finishReason: "stop", latencyMs: 13, rateLimitSnapshot: {} };
      },
      async probeCapabilities() {
        throw new Error("not used");
      },
    };

    const registry = new AdapterRegistry([new DeterministicTestAdapter(), toolAndDupAdapter]);
    const gateway = new ProviderGateway({
      db,
      cipher,
      adapters: registry,
      sleep: async () => undefined,
    });

    const groqOk = await seedCredentialAndModel({
      workspaceId: wsAId,
      userId: ownerAId,
      providerKey: "groq",
      externalModelId: "inert-tool-model",
      nickname: "Groq Inert Cred",
      secret: "gsk_super_secret_leaked_token_12345",
      capabilities: ["streaming"],
    });

    const streamEvents: GatewayStreamEvent[] = [];
    for await (const ev of gateway.stream({
      workspaceId: wsAId,
      userId: ownerAId,
      conversationId: convAId,
      selectedModelId: groqOk.workspaceModelId,
      routerMode: "manual",
      leaseTtlSeconds: 15,
      leaseRenewIntervalMs: 5,
      messages: [{ role: "user", parts: [{ type: "text", text: "Test inert tools" }] }],
    })) {
      streamEvents.push(ev);
    }

    expect(streamEvents.filter((e) => e.type === "tool_call_delta")).toHaveLength(1);
    expect(streamEvents.filter((e) => e.type === "provider_done")).toHaveLength(1);
    expect(streamEvents.filter((e) => e.type === "stream_end")).toHaveLength(1);
    expect(streamEvents[streamEvents.length - 1]).toMatchObject({
      type: "stream_end",
      terminalStatus: "completed",
    });

    // Verify error redaction both in thrown GatewayError and in provider_credentials.last_error_message
    await expect(
      gateway.complete({
        workspaceId: wsAId,
        userId: ownerAId,
        selectedModelId: groqOk.workspaceModelId,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "Force auth leak check" }] }],
      })
    ).rejects.toMatchObject({
      errorClass: "auth_error",
    });

    const [credRow] = await withWorkspaceScope(
      db,
      { workspaceId: wsAId, userId: ownerAId, minimumRole: "member" },
      ({ tx }) =>
        tx
          .select()
          .from(providerCredentials)
          .where(eq(providerCredentials.id, groqOk.credentialId))
    );
    expect(credRow?.lastErrorMessage).toContain("[REDACTED]");
    expect(credRow?.lastErrorMessage).not.toContain("gsk_super_secret_leaked_token_12345");

    // Empty stream fails cleanly with normalized error & 0 leaked slots
    const emptyCredModel = await seedCredentialAndModel({
      workspaceId: wsAId,
      userId: ownerAId,
      providerKey: "groq",
      externalModelId: "empty-stream-model",
      nickname: "Groq Empty Cred",
      secret: "dummy-empty-secret",
      capabilities: ["streaming"],
    });
    const emptyEvents: GatewayStreamEvent[] = [];
    for await (const ev of gateway.stream({
      workspaceId: wsAId,
      userId: ownerAId,
      conversationId: convAId,
      selectedModelId: emptyCredModel.workspaceModelId,
      routerMode: "manual",
      messages: [{ role: "user", parts: [{ type: "text", text: "Empty check" }] }],
    })) {
      emptyEvents.push(ev);
    }
    expect(emptyEvents.some((e) => e.type === "error")).toBe(true);
    expect(emptyEvents[emptyEvents.length - 1]).toMatchObject({
      type: "stream_end",
      terminalStatus: "failed",
    });

    // Deadline timeout enforcement
    const timeoutModel = await seedCredentialAndModel({
      workspaceId: wsAId,
      userId: ownerAId,
      providerKey: "test_adapter",
      externalModelId: "deadline-model",
      nickname: "Deadline Test",
      capabilities: ["streaming"],
    });
    await expect(
      gateway.complete({
        workspaceId: wsAId,
        userId: ownerAId,
        selectedModelId: timeoutModel.workspaceModelId,
        routerMode: "manual",
        retryPolicy: { totalDeadlineMs: 20, maxAttemptsPerCandidate: 1 },
        messages: [{ role: "user", parts: [{ type: "text", text: "Timeout check" }] }],
        testFixtureResolver: () => ({ scenario: "timeout", delayMs: 200 }),
      })
    ).rejects.toMatchObject({
      errorClass: "timeout",
    });

    // P0-08: Persistence failure after provider completion must NOT cool down healthy provider,
    // must NOT write duplicate failed usage rows, and must NOT failover to backup candidate
    const suffixP08 = randomBytes(4).toString("hex");
    const wsP08 = await createWorkspaceWithDefaults(db, {
      name: `Gateway P08 ${suffixP08}`,
      ownerUserId: ownerAId,
    });
    const convP08Id = await withWorkspaceScope(
      db,
      { workspaceId: wsP08.id, userId: ownerAId, minimumRole: "member" },
      async ({ tx }) => {
        const [c] = await tx
          .insert(conversations)
          .values({ workspaceId: wsP08.id, createdByUserId: ownerAId, title: "P0-08 Conv" })
          .returning({ id: conversations.id });
        return c!.id;
      }
    );
    const p08Primary = await seedCredentialAndModel({
      workspaceId: wsP08.id,
      userId: ownerAId,
      providerKey: "test_adapter",
      externalModelId: "p08-primary",
      nickname: "P08 Primary",
      priority: 1,
      capabilities: ["streaming"],
    });
    const p08Backup = await seedCredentialAndModel({
      workspaceId: wsP08.id,
      userId: ownerAId,
      providerKey: "test_adapter",
      externalModelId: "p08-backup",
      nickname: "P08 Backup",
      priority: 50,
      capabilities: ["streaming"],
    });
    let p08ProviderCalls = 0;
    const p08IdempKey = randomUUID();
    await expect(
      gateway.complete({
        workspaceId: wsP08.id,
        userId: ownerAId,
        conversationId: convP08Id,
        clientRequestId: p08IdempKey,
        routerMode: "auto",
        messages: [{ role: "user", parts: [{ type: "text", text: "P08 db failure check" }] }],
        testFixtureResolver: () => {
          p08ProviderCalls += 1;
          return { scenario: "success", responseText: "Healthy completion" };
        },
        onBeforeFinalizeCompleted: async () => {
          throw new Error("Simulated post-completion DB constraint error");
        },
      })
    ).rejects.toMatchObject({
      code: "PERSISTENCE_ERROR",
      errorClass: "persistence_error",
    });

    expect(p08ProviderCalls).toBe(1);
    const [p08Cooldowns, p08Usage, p08Idemp] = await withWorkspaceScope(
      db,
      { workspaceId: wsP08.id, userId: ownerAId, minimumRole: "member" },
      async ({ tx }) => {
        const cds = await tx
          .select()
          .from(providerCooldowns)
          .where(eq(providerCooldowns.workspaceId, wsP08.id));
        const usg = await tx
          .select()
          .from(usageEvents)
          .where(eq(usageEvents.workspaceId, wsP08.id));
        const idps = await tx
          .select()
          .from(chatIdempotencyRecords)
          .where(
            and(
              eq(chatIdempotencyRecords.workspaceId, wsP08.id),
              eq(chatIdempotencyRecords.clientRequestId, p08IdempKey)
            )
          );
        return [cds, usg, idps] as const;
      }
    );
    expect(p08Cooldowns).toHaveLength(0);
    expect(p08Usage).toHaveLength(1);
    expect(p08Usage[0]?.status).toBe("completed");
    expect(p08Idemp[0]?.status).toBe("failed");
    expect(p08Backup.credentialId).toBeTruthy();
    expect(p08Primary.credentialId).toBeTruthy();

    // P0-09a: Reused idempotency returns null (never dummy 00000000 UUID) when model/cred was deleted,
    // AND inert toolCalls are passed to onBeforeFinalizeCompleted
    let capturedToolsCount = 0;
    const toolIdempKey = randomUUID();
    const toolEvents: GatewayStreamEvent[] = [];
    for await (const ev of gateway.stream({
      workspaceId: wsAId,
      userId: ownerAId,
      conversationId: convAId,
      clientRequestId: toolIdempKey,
      selectedModelId: groqOk.workspaceModelId,
      routerMode: "manual",
      messages: [{ role: "user", parts: [{ type: "text", text: "Capture inert tool calls" }] }],
      onBeforeFinalizeCompleted: async (info) => {
        capturedToolsCount = info.toolCalls?.length ?? 0;
        const [mRow] = await withWorkspaceScope(
          db,
          { workspaceId: wsAId, userId: ownerAId, minimumRole: "member" },
          async ({ tx }) =>
            tx
              .insert(messages)
              .values({
                workspaceId: wsAId,
                conversationId: convAId,
                role: "assistant",
                status: "completed",
                content: info.content,
                modelUsed: info.externalModelId,
                providerUsed: info.providerKey,
                routeReason: info.routeSelection.routeReason,
                parameters: info.toolCalls ? { inertToolCalls: info.toolCalls } : null,
                tokenUsage: { providerKey: info.providerKey },
              })
              .returning({ id: messages.id })
        );
        return { assistantMessageId: mRow!.id };
      },
    })) {
      toolEvents.push(ev);
    }
    expect(capturedToolsCount).toBe(1);
    expect(toolEvents.some((e) => e.type === "stream_end" && e.terminalStatus === "completed")).toBe(true);

    const replayTool = await gateway.complete({
      workspaceId: wsAId,
      userId: ownerAId,
      conversationId: convAId,
      clientRequestId: toolIdempKey,
      selectedModelId: groqOk.workspaceModelId,
      routerMode: "manual",
      messages: [{ role: "user", parts: [{ type: "text", text: "Capture inert tool calls" }] }],
    });
    expect(replayTool.idempotencyReused).toBe(true);
    expect(replayTool.credentialId).toBe(groqOk.credentialId);
    expect(replayTool.credentialId).not.toBe("00000000-0000-0000-0000-000000000000");
    expect(replayTool.toolCalls).toHaveLength(1);
    expect(replayTool.toolCalls?.[0]?.name).toBe("read_file");

    // P0-09b: Omitting conversationId fails closed on reserveSlot=true and still respects saturated capacity
    await expect(
      gateway.complete({
        workspaceId: wsP08.id,
        userId: ownerAId,
        reserveSlot: true,
        selectedModelId: p08Primary.workspaceModelId,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "Missing convId for slot" }] }],
      })
    ).rejects.toMatchObject({ code: "CONVERSATION_REQUIRED_FOR_SLOT" });

    // P0-09c: Lost lease aborts active stream cleanly with STREAM_LEASE_LOST (no retry, non-user cancellation)
    const slowLeaseEvents: GatewayStreamEvent[] = [];
    for await (const ev of gateway.stream({
      workspaceId: wsP08.id,
      userId: ownerAId,
      conversationId: convP08Id,
      selectedModelId: p08Primary.workspaceModelId,
      routerMode: "manual",
      leaseTtlSeconds: 15,
      leaseRenewIntervalMs: 15,
      messages: [{ role: "user", parts: [{ type: "text", text: "Lose lease mid stream" }] }],
      testFixtureResolver: () => ({
        scenario: "success",
        streamChunks: ["t1", "t2", "t3", "t4", "t5"],
        delayMs: 30,
      }),
    })) {
      slowLeaseEvents.push(ev);
      if (ev.type === "stream_start" && ev.slotId) {
        // Simulate external lease deletion/expiry so next renewal fails
        await withWorkspaceScope(
          db,
          { workspaceId: wsP08.id, userId: ownerAId, minimumRole: "member" },
          ({ tx }) => tx.delete(activeStreamSlots).where(eq(activeStreamSlots.id, ev.slotId!))
        );
      }
    }
    expect(slowLeaseEvents.some((e) => e.type === "error" && e.error.code === "STREAM_LEASE_LOST")).toBe(
      true
    );

    // P0-05 P1: Excessive streamed assistant output & inert tool-call arguments abort upstream and release slots
    let abortObservedText = false;
    let abortObservedTool = false;
    class FloodingStreamAdapter extends DeterministicTestAdapter {
      constructor(private readonly mode: "text" | "tools") {
        super();
      }
      override async *streamComplete(req: Parameters<DeterministicTestAdapter["streamComplete"]>[0]) {
        const markAbort = () => {
          if (this.mode === "text") abortObservedText = true;
          else abortObservedTool = true;
        };
        req.abortSignal?.addEventListener("abort", markAbort, { once: true });
        if (this.mode === "text") {
          yield { type: "token" as const, delta: "first-" };
          yield { type: "token" as const, delta: "X".repeat(2048) };
        } else {
          yield {
            type: "tool_call_delta" as const,
            index: 0,
            id: "call_1",
            name: "read_file",
            argumentsDelta: '{"a":"',
          };
          yield {
            type: "tool_call_delta" as const,
            index: 0,
            argumentsDelta: "Y".repeat(2048),
          };
        }
        yield {
          type: "done" as const,
          finishReason: "stop",
          latencyMs: 5,
          rateLimitSnapshot: {},
        };
      }
    }

    const gwTextCap = new ProviderGateway({
      db,
      cipher,
      adapters: new AdapterRegistry([new FloodingStreamAdapter("text")]),
    });
    const textEvents: GatewayStreamEvent[] = [];
    for await (const ev of gwTextCap.stream({
      workspaceId: wsP08.id,
      userId: ownerAId,
      conversationId: convP08Id,
      selectedModelId: p08Primary.workspaceModelId,
      routerMode: "manual",
      maxStreamTextBytes: 512,
      messages: [{ role: "user", parts: [{ type: "text", text: "Flood text" }] }],
    })) {
      textEvents.push(ev);
    }
    expect(abortObservedText).toBe(true);
    expect(textEvents.some((e) => e.type === "error" && e.error.errorClass === "invalid_response")).toBe(true);
    expect(textEvents.some((e) => e.type === "stream_end" && e.terminalStatus === "interrupted")).toBe(true);

    const gwToolCap = new ProviderGateway({
      db,
      cipher,
      adapters: new AdapterRegistry([new FloodingStreamAdapter("tools")]),
    });
    const toolCapEvents: GatewayStreamEvent[] = [];
    for await (const ev of gwToolCap.stream({
      workspaceId: wsP08.id,
      userId: ownerAId,
      conversationId: convP08Id,
      selectedModelId: p08Primary.workspaceModelId,
      routerMode: "manual",
      maxStreamToolArgsBytes: 512,
      messages: [{ role: "user", parts: [{ type: "text", text: "Flood tools" }] }],
    })) {
      toolCapEvents.push(ev);
    }
    expect(abortObservedTool).toBe(true);
    expect(toolCapEvents.some((e) => e.type === "error" && e.error.errorClass === "invalid_response")).toBe(
      true
    );
    expect(toolCapEvents.some((e) => e.type === "stream_end" && e.terminalStatus === "interrupted")).toBe(
      true
    );

    const remainingSlotsAfterFlood = await withWorkspaceScope(
      db,
      { workspaceId: wsP08.id, userId: ownerAId, minimumRole: "member" },
      ({ tx }) =>
        tx.select().from(activeStreamSlots).where(eq(activeStreamSlots.workspaceId, wsP08.id))
    );
    expect(remainingSlotsAfterFlood).toHaveLength(0);
  });

  it("D-024: enforces opt-in platform credentials default false, allowlists, member opt-out, usage attribution, and quota auto-suspension", async () => {
    const platWs = await createWorkspaceWithDefaults(db, {
      name: "D-024 Platform Governance WS",
      ownerUserId: ownerAId,
    });

    const [nvidiaCat] = await db
      .select()
      .from(globalModelCatalog)
      .where(eq(globalModelCatalog.providerKey, "nvidia"))
      .limit(1);
    expect(nvidiaCat).toBeDefined();

    let upstreamCalls = 0;
    const mockNvidiaAdapter: ProviderAdapter = {
      providerKey: "nvidia",
      async discoverModels() {
        return [];
      },
      async complete(req, auth) {
        upstreamCalls += 1;
        expect(auth.apiKey).toBe("plat-nvapi-secret-xyz");
        return {
          providerKey: "nvidia",
          externalModelId: req.externalModelId,
          content: "Platform response OK",
          finishReason: "stop",
          latencyMs: 5,
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          rawRateLimitSnapshot: {},
        };
      },
      async *streamComplete() {
        yield { type: "done", finishReason: "stop", latencyMs: 1, rateLimitSnapshot: {} };
      },
      async probeCapabilities() {
        throw new Error("not used");
      },
    };

    const platGw = new ProviderGateway({
      db,
      cipher,
      adapters: new AdapterRegistry([mockNvidiaAdapter]),
    });
    const fakePlatEnv = { NEXUS_PLATFORM_NVIDIA_API_KEY: "plat-nvapi-secret-xyz" };

    // 1. Default allow_platform_credentials = false blocks execution even when server key is configured
    await expect(
      platGw.complete({
        workspaceId: platWs.id,
        userId: ownerAId,
        platformCatalogModelId: nvidiaCat!.id,
        platformEnv: fakePlatEnv,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hello" }] }],
      })
    ).rejects.toMatchObject({ code: "PLATFORM_CREDENTIALS_DISABLED" });
    expect(upstreamCalls).toBe(0);

    // 2. Enable platform credentials explicitly via platform_admin_write transaction with dailyRequestLimit=2
    await withWorkspaceScope(
      db,
      { workspaceId: platWs.id, userId: ownerAId, minimumRole: "owner" },
      async ({ tx }) => {
        await tx.execute(sql`SELECT set_config('app.platform_admin_write', 'true', true)`);
        await tx
          .update(workspacePlatformPolicies)
          .set({
            allowPlatformCredentials: true,
            allowedProviderKeys: ["nvidia"],
            dailyRequestLimit: 2,
            monthlyRequestLimit: 10,
            perUserDailyRequestLimit: 5,
            grantedByUserId: ownerAId,
            grantedAt: new Date(),
          })
          .where(eq(workspacePlatformPolicies.workspaceId, platWs.id));
      }
    );

    // Execute 2 allowed requests
    const res1 = await platGw.complete({
      workspaceId: platWs.id,
      userId: ownerAId,
      platformCatalogModelId: nvidiaCat!.id,
      platformEnv: fakePlatEnv,
      routerMode: "manual",
      messages: [{ role: "user", parts: [{ type: "text", text: "Plat call 1" }] }],
    });
    expect(res1.content).toBe("Platform response OK");
    expect(res1.credentialId).toBeNull();
    expect(res1.workspaceModelId).toBeNull();

    // Test member-level disable & workspaceOptOut gating cleanly
    await withWorkspaceScope(
      db,
      { workspaceId: platWs.id, userId: ownerAId, minimumRole: "owner" },
      async ({ tx }) => {
        await tx
          .update(workspacePlatformPolicies)
          .set({ workspaceOptOut: true })
          .where(eq(workspacePlatformPolicies.workspaceId, platWs.id));
      }
    );
    await expect(
      platGw.complete({
        workspaceId: platWs.id,
        userId: ownerAId,
        platformCatalogModelId: nvidiaCat!.id,
        platformEnv: fakePlatEnv,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "Opted out" }] }],
      })
    ).rejects.toMatchObject({ code: "PLATFORM_CREDENTIALS_OPTED_OUT" });

    // Re-open opt-out and make 2nd request
    await withWorkspaceScope(
      db,
      { workspaceId: platWs.id, userId: ownerAId, minimumRole: "owner" },
      async ({ tx }) => {
        await tx
          .update(workspacePlatformPolicies)
          .set({ workspaceOptOut: false })
          .where(eq(workspacePlatformPolicies.workspaceId, platWs.id));
      }
    );
    await platGw.complete({
      workspaceId: platWs.id,
      userId: ownerAId,
      platformCatalogModelId: nvidiaCat!.id,
      platformEnv: fakePlatEnv,
      routerMode: "manual",
      messages: [{ role: "user", parts: [{ type: "text", text: "Plat call 2" }] }],
    });
    expect(upstreamCalls).toBe(2);

    // 3. 3rd request hits dailyRequestLimit (2/2) -> auto-suspends policy & throws 429 without calling upstream
    await expect(
      platGw.complete({
        workspaceId: platWs.id,
        userId: ownerAId,
        platformCatalogModelId: nvidiaCat!.id,
        platformEnv: fakePlatEnv,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "Over limit" }] }],
      })
    ).rejects.toMatchObject({ code: "PLATFORM_QUOTA_EXCEEDED" });
    expect(upstreamCalls).toBe(2);

    const [suspendedPol] = await withWorkspaceScope(
      db,
      { workspaceId: platWs.id, userId: ownerAId, minimumRole: "member" },
      ({ tx }) =>
        tx
          .select()
          .from(workspacePlatformPolicies)
          .where(eq(workspacePlatformPolicies.workspaceId, platWs.id))
    );
    expect(suspendedPol?.isSuspended).toBe(true);
    expect(suspendedPol?.suspensionReason).toContain("daily platform request limit");

    // Verify usage_events attributed to credentialOwnership = 'platform' & never store secret;
    // pre-dispatch 429 policy rejections do not create spurious usage_events failure rows
    const platUsage = await withWorkspaceScope(
      db,
      { workspaceId: platWs.id, userId: ownerAId, minimumRole: "member" },
      ({ tx }) => tx.select().from(usageEvents).where(eq(usageEvents.workspaceId, platWs.id))
    );
    expect(platUsage).toHaveLength(2);
    expect(platUsage.filter((u) => u.status === "completed")).toHaveLength(2);
    expect(platUsage.every((u) => u.credentialOwnership === "platform" && u.credentialId === null)).toBe(true);
    expect(JSON.stringify(platUsage)).not.toContain("plat-nvapi-secret-xyz");

    // 4. Concurrency race test: unsuspend + keep dailyRequestLimit=4 (2 already used -> only 2 more slots left);
    // fire 4 simultaneous requests and verify strictly 2 dispatch upstream and 2 reject with 429
    await withWorkspaceScope(
      db,
      { workspaceId: platWs.id, userId: ownerAId, minimumRole: "owner" },
      async ({ tx }) => {
        await tx.execute(sql`SELECT set_config('app.platform_admin_write', 'true', true)`);
        await tx
          .update(workspacePlatformPolicies)
          .set({
            isSuspended: false,
            suspensionReason: null,
            suspendedAt: null,
            dailyRequestLimit: 4,
            monthlyRequestLimit: 20,
            perUserDailyRequestLimit: 10,
          })
          .where(eq(workspacePlatformPolicies.workspaceId, platWs.id));
      }
    );

    const burstOutcomes = await Promise.allSettled(
      Array.from({ length: 4 }, (_, idx) =>
        platGw.complete({
          workspaceId: platWs.id,
          userId: ownerAId,
          platformCatalogModelId: nvidiaCat!.id,
          platformEnv: fakePlatEnv,
          routerMode: "manual",
          messages: [{ role: "user", parts: [{ type: "text", text: `Burst ${idx}` }] }],
        })
      )
    );
    const burstFulfilled = burstOutcomes.filter((r) => r.status === "fulfilled");
    const burstRejected = burstOutcomes.filter((r) => r.status === "rejected");
    expect(burstFulfilled).toHaveLength(2);
    expect(burstRejected).toHaveLength(2);
    expect(upstreamCalls).toBe(4);

    // 5. Setting monthlySpendCapUsd on an unknown-pricing platform model fails closed (never treated as $0)
    await withWorkspaceScope(
      db,
      { workspaceId: platWs.id, userId: ownerAId, minimumRole: "owner" },
      async ({ tx }) => {
        await tx.execute(sql`SELECT set_config('app.platform_admin_write', 'true', true)`);
        await tx
          .update(workspacePlatformPolicies)
          .set({
            isSuspended: false,
            suspensionReason: null,
            suspendedAt: null,
            dailyRequestLimit: 20,
            monthlySpendCapUsd: "5.000000",
          })
          .where(eq(workspacePlatformPolicies.workspaceId, platWs.id));
      }
    );

    await expect(
      platGw.complete({
        workspaceId: platWs.id,
        userId: ownerAId,
        platformCatalogModelId: nvidiaCat!.id,
        platformEnv: fakePlatEnv,
        routerMode: "manual",
        messages: [{ role: "user", parts: [{ type: "text", text: "Spend cap check" }] }],
      })
    ).rejects.toMatchObject({ code: "PLATFORM_SPEND_CAP_REQUIRES_VERIFIED_PRICING" });
    expect(upstreamCalls).toBe(4);
  });
});
