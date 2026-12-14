import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { env } from "../config/env.ts";
import { PrismaClient } from "../generated/prisma/client.ts";

/**
 * Every connection works in UTC. The adapter sends and reads timestamps without a zone, so on a
 * server whose TimeZone isn't UTC (local Postgres in Asia/Kolkata) every stored time would be off
 * by that offset against SQL now() and column defaults. A SET per new connection (not a startup
 * option) also works through Supabase's pooler. The pool waits for it before handing the connection
 * out, and drops the connection if it fails.
 */
const pool = new pg.Pool({
  connectionString: env.databaseUrl,
  max: env.dbPoolMax,
  // @types/pg types this as returning void, but pg-pool awaits the returned promise.
  // eslint-disable-next-line @typescript-eslint/no-misused-promises
  onConnect: async (client) => {
    await client.query("SET TIME ZONE 'UTC'");
  },
});

/**
 * The one Prisma client for the whole app. Prisma 7 talks to Postgres through a driver
 * adapter (node-postgres here); the pool above is closed with the client.
 */
export const prisma = new PrismaClient({
  adapter: new PrismaPg(pool, { disposeExternalPool: true }),
  log: env.isProduction ? ["error"] : ["warn", "error"],
});

/** True when a trivial query succeeds within `timeoutMs`. Used by /health/ready. */
export async function databaseIsReachable(timeoutMs = 2000): Promise<boolean> {
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise((_, reject) => {
        setTimeout(() => {
          reject(new Error("timeout"));
        }, timeoutMs).unref();
      }),
    ]);
    return true;
  } catch {
    return false;
  }
}

/** Closes the pool on shutdown, so the database frees this process's connections at once. */
export async function closeDatabase(): Promise<void> {
  await prisma.$disconnect();
}
