import { Client } from "pg";

import { CHAT_DATABASE_URL } from "../config";

/** Connection as the read-only chat role (schema mm); the caller connects and closes it. */
export function createChatDbClient(): Client {
  return new Client({
    connectionString: CHAT_DATABASE_URL,
    connectionTimeoutMillis: 5000,
  });
}
