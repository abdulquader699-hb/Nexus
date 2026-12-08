import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema.js";

export type NexusDatabase = NodePgDatabase<typeof schema>;

export interface DbPoolOptions {
  /** Optional PostgreSQL role to activate per session (e.g. "nexus_app" for NOBYPASSRLS enforcement). */
  role?: string;
  max?: number;
}

export function createDbPool(connectionString: string, opts?: DbPoolOptions): Pool {
  const safeRole = opts?.role && /^[a-z_][a-z0-9_]*$/i.test(opts.role) ? opts.role : undefined;
  return new Pool({
    connectionString,
    max: opts?.max ?? 10,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 5_000,
    ...(safeRole ? { options: `-c role=${safeRole}` } : {}),
  });
}

export function createDbClient(pool: Pool): NexusDatabase {
  return drizzle(pool, { schema });
}
