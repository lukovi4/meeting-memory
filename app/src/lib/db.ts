import { Client } from "pg";

import { DATABASE_URL } from "./config";

/** A new database connection; the caller connects and closes it. */
export function createDbClient(): Client {
  return new Client({
    connectionString: DATABASE_URL,
    connectionTimeoutMillis: 5000,
  });
}
