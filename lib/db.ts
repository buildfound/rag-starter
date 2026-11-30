import { Pool } from "pg";

const globalForDb = globalThis as typeof globalThis & {
  __ragStarterPool?: Pool;
};

export function getPool(): Pool {
  if (!globalForDb.__ragStarterPool) {
    const connectionString = process.env.DATABASE_URL;

    if (!connectionString) {
      throw new Error("DATABASE_URL is not set");
    }

    globalForDb.__ragStarterPool = new Pool({ connectionString });
  }

  return globalForDb.__ragStarterPool;
}
