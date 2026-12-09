import { createDbClient, createDbPool } from "@nexus/db";
import { buildApp } from "./app.js";
import { loadRootEnvFile, parseApiEnv } from "./env.js";

async function main() {
  loadRootEnvFile();
  const env = parseApiEnv();
  const pool = createDbPool(env.DATABASE_URL, { role: "nexus_app" });
  const db = createDbClient(pool);
  const app = await buildApp({ env, db, pool, enableBackgroundGc: true });

  const shutdown = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await app.listen({ host: env.API_HOST, port: env.API_PORT });
}

main().catch((err) => {
  console.error("[nexus:api] Fatal startup error:", err);
  process.exit(1);
});
