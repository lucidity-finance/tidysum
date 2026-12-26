import { fileURLToPath } from "node:url";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import * as schema from "./schema.js";

export type Db = NodePgDatabase<typeof schema> & { $client: pg.Pool };

export interface DbHandle {
  db: Db;
  close(): Promise<void>;
}

export function connect(databaseUrl: string, limits: pg.PoolConfig = {}): DbHandle {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 5, ...limits });
  return { db: onPool(pool), close: () => pool.end() };
}

/**
 * Drizzle over a pool. Its own `transaction` never gives a connection back when that is lost
 * before the transaction begins, so a few of those would use the pool up for good.
 */
export function onPool(pool: pg.Pool): Db {
  const db = drizzle(pool, { schema });
  db.transaction = async (work, config) => {
    const client = await pool.connect();
    try {
      return await drizzle(client, { schema }).transaction(work, config);
    } finally {
      client.release();
    }
  };
  return db;
}

/**
 * For a server that must outlive Postgres restarting: a connection lost while idle is reported by
 * the pool, one lost in use by the connection itself as well as by its query. Unheard, either
 * would end the process.
 */
export function outliveDatabase(pool: pg.Pool): void {
  pool.on("error", (err) => console.error("database connection lost:", err.message));
  pool.on("connect", (client) => client.on("error", () => {}));
}

const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

export async function runMigrations(db: Db): Promise<void> {
  await migrate(db, { migrationsFolder });
}
