// Connection check from the command line: npm run check (in app/).
// Exits with 0 only if every check passes. The API keys are never printed.

import { checkClaude, checkDb, checkKey } from "../src/lib/checks";

async function main(): Promise<number> {
  console.log("Connection check");

  console.log("1. API keys");
  const key = checkKey();
  console.log(`   ANTHROPIC_API_KEY: ${key.found ? "found" : "not found"}`);
  console.log(`   VOYAGE_API_KEY: ${key.voyageFound ? "found" : "not found"}`);

  console.log("2. PostgreSQL");
  const db = await checkDb();
  console.log(`   address: ${db.address}`);
  if (db.version) console.log(`   version: PostgreSQL ${db.version}`);
  if (db.roundtrip) {
    const r = db.roundtrip;
    console.log(`   write and read back (Russian/English): ${r.ok ? "match" : "MISMATCH"}`);
    if (!r.ok) {
      console.log(`   written: ${JSON.stringify(r.written)}`);
      console.log(`   read: ${JSON.stringify(r.read)}`);
    }
  }
  for (const ext of db.extensions ?? []) {
    console.log(
      ext.available
        ? `   extension ${ext.name}: available (version ${ext.version})`
        : `   extension ${ext.name}: not in the image`,
    );
  }
  if (db.error) {
    console.log(`   ERROR: ${db.error}`);
    console.log(`   error text: ${db.errorText}`);
  }

  console.log("3. Claude");
  const claude = await checkClaude();
  console.log(`   model: ${claude.model}`);
  if (claude.skipped) {
    console.log(`   ${claude.error}`);
  } else if (claude.respondedModel) {
    console.log(`   responding model: ${claude.respondedModel}`);
    console.log(`   reply: ${claude.text || "(empty)"}`);
    console.log(`   tokens: input ${claude.inputTokens}, output ${claude.outputTokens}`);
    console.log(`   time: ${claude.elapsedMs} ms`);
    console.log(`   stop reason: ${claude.stopReason}`);
    if (!claude.ok) console.log(`   ERROR: ${claude.error}`);
  } else {
    console.log(`   ERROR: ${claude.error}.`);
    if (claude.status !== undefined) {
      console.log(`   status: ${claude.status}, type: ${claude.errorType ?? "-"}`);
    }
    console.log(`   error text: ${claude.errorText}`);
    if (claude.requestId) console.log(`   request-id: ${claude.requestId}`);
  }

  const allOk = key.found && db.ok && claude.ok;
  console.log();
  console.log(
    `Summary: key ${key.found ? "yes" : "no"}, database ${db.ok ? "yes" : "no"}, ` +
      `Claude ${claude.ok ? "yes" : "no"}`,
  );
  console.log(allOk ? "ALL OK" : "THERE ARE ERRORS");
  return allOk ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error("Check crashed:", e instanceof Error ? e.name : "Error");
    process.exitCode = 1;
  },
);
