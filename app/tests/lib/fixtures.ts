// Expected answers and reference files read by the tests (app/tests/fixtures).
// The product code in app/src and the pipeline in app/scripts never read them.

import path from "node:path";

import { PROJECT_ROOT } from "../../src/lib/config";

export const FIXTURES_DIR = path.join(PROJECT_ROOT, "app", "tests", "fixtures");

/** Path of a fixture file, e.g. fixturePath("expected.json"). */
export function fixturePath(name: string): string {
  return path.join(FIXTURES_DIR, name);
}
