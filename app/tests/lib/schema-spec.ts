// Reads the reference schema from tests/fixtures/db-schema.js (a plain script with
// no exports); `npm run test:db` compares the live mm schema against it.

import fs from "node:fs";
import vm from "node:vm";

import { fixturePath } from "./fixtures";

export const SCHEMA_SPEC_FILE = fixturePath("db-schema.js");

export type SpecField = {
  name: string;
  type: string;
  pk?: boolean;
  /** Referenced column as "table.column". */
  fk?: string;
  nullable?: boolean;
  note: string;
};
export type SpecTable = { name: string; label: string; layer: string; note: string; fields: SpecField[] };
export type SpecLayer = { id: string; title: string; note: string };

export function readSchemaSpec(file: string = SCHEMA_SPEC_FILE): {
  layers: SpecLayer[];
  tables: SpecTable[];
} {
  const code = fs.readFileSync(file, "utf8");
  // The file declares const DB_LAYERS and DB_TABLES; the trailing expression returns them.
  const result: unknown = vm.runInNewContext(`${code}\n;({ DB_LAYERS, DB_TABLES })`, {});
  const { DB_LAYERS, DB_TABLES } = result as { DB_LAYERS: unknown; DB_TABLES: unknown };
  if (!Array.isArray(DB_LAYERS) || !Array.isArray(DB_TABLES)) {
    throw new Error(`${file}: DB_LAYERS and DB_TABLES not found`);
  }
  for (const t of DB_TABLES as SpecTable[]) {
    if (typeof t.name !== "string" || !Array.isArray(t.fields)) {
      throw new Error(`${file}: a table has no name or fields`);
    }
  }
  return { layers: DB_LAYERS as SpecLayer[], tables: DB_TABLES as SpecTable[] };
}
