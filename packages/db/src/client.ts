import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema.js";

export type NexusDatabase = NodePgDatabase<typeof schema>;

export function createDbPool(connectionString: string): Pool {
  return new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 5_000,
  });
}

export function createDbClient(pool: Pool): NexusDatabase {
  return drizzle(pool, { schema });
}
