import { resolve } from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDbClient, createDbPool } from "./client.js";

export async function runMigrations(connectionString: string): Promise<void> {
  const pool = createDbPool(connectionString);
  const db = createDbClient(pool);
  try {
    const migrationsFolder = resolve(import.meta.dirname, "../drizzle");
    await migrate(db, { migrationsFolder });
  } finally {
    await pool.end();
  }
}

const isCli =
  process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename);

if (isCli) {
  const dbUrl =
    process.env.DATABASE_URL ??
    "postgresql://nexus:nexus_dev_change_me@127.0.0.1:5432/nexus";
  runMigrations(dbUrl)
    .then(() => {
      console.log("[nexus:db] Migrations applied successfully.");
    })
    .catch((err) => {
      console.error("[nexus:db] Migration failed:", err);
      process.exit(1);
    });
}
