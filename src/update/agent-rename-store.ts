import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { serialize } from "node:v8";
import { load } from "sqlite-vec";

// Compare immutable history and the expected key-to-UUID mapping without retaining messages.
function historyDigest(db: DatabaseSync, projectKeys: boolean) {
  const hash = createHash("sha256");
  const key = projectKeys ? "next_id(session_key)" : "session_key";
  for (const sql of [
    "SELECT * FROM transcript_events ORDER BY session_id,seq",
    "SELECT session_id,generation,archive_blob,archive_sha256 FROM session_transcript_archives ORDER BY session_id,generation",
    "SELECT session_id,previous_session_id FROM session_windows ORDER BY session_id",
    "SELECT " + key + " AS k,current_session_id FROM session_nodes ORDER BY k,current_session_id",
    "SELECT " + key + " AS k,session_id FROM session_windows ORDER BY k,session_id",
    "SELECT " + key + " AS k,session_id FROM session_transcript_archives ORDER BY k,session_id",
  ]) {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    let count = 0;
    for (const row of statement.iterate()) {
      const bytes = serialize(Object.values(row));
      hash.update(String(bytes.length) + ":").update(bytes);
      count++;
    }
    hash.update("rows:" + count + ";");
  }
  return hash.digest("hex");
}

export function convertAgentStore(file: string, from: string, to: string, destination: string) {
  const db = new DatabaseSync(file, { allowExtension: true });
  try {
    load(db);
    db.enableLoadExtension(false);
    const prefix = "agent:" + from + ":";
    db.function("next_id", (key) =>
      typeof key === "string" && key.startsWith(prefix)
        ? "agent:" + to + ":" + key.slice(prefix.length)
        : key,
    );
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON");
    assert.equal(
      db.prepare("SELECT schema_version FROM schema_meta WHERE meta_key='primary'").get()
        ?.schema_version,
      48,
    );
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM schema_meta WHERE agent_id IS NOT ?").get(from)?.n,
      0,
    );
    const expectedHistory = historyDigest(db, true);
    const sessions = db
      .prepare("SELECT current_session_id FROM session_nodes ORDER BY current_session_id")
      .all();
    for (const row of db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE '%VIRTUAL%'")
      .all()) {
      const table = String(row.name);
      if (!/^[a-zA-Z0-9_]+$/.test(table)) {
        continue;
      }
      for (const column of db
        .prepare("SELECT name FROM pragma_table_xinfo(?) WHERE hidden=0")
        .all(table)) {
        const c = String(column.name);
        if (!/^[a-zA-Z0-9_]+$/.test(c)) {
          continue;
        }
        if (
          c === "session_key" ||
          c.endsWith("_session_key") ||
          c === "family_key" ||
          c === "spawned_by"
        ) {
          db.prepare(
            "UPDATE " +
              table +
              " SET " +
              c +
              "=next_id(" +
              c +
              ") WHERE " +
              c +
              "<>next_id(" +
              c +
              ")",
          ).run();
        }
        if (c === "agent_id") {
          db.prepare("UPDATE " + table + " SET agent_id=? WHERE agent_id=?").run(to, from);
        }
      }
    }
    for (const [table, col] of [
      ["cache_entries", "key"],
      ["session_usage_sources", "rollup_key"],
    ] as const) {
      // Fresh stores may have no usage cache until the first usage aggregation.
      if (
        table === "session_usage_sources" &&
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(table)
      ) {
        continue;
      }
      const start = "sqlite:" + from + ":";
      for (const row of db
        .prepare("SELECT " + col + " AS k FROM " + table + " WHERE instr(" + col + ",?)=1")
        .all(start)) {
        const k = String(row.k),
          end = k.indexOf(":", start.length);
        assert(end > start.length);
        db.prepare("UPDATE " + table + " SET " + col + "=? WHERE " + col + "=?").run(
          "sqlite:" + to + ":" + k.slice(start.length, end) + ":" + destination,
          k,
        );
      }
    }
    for (const field of [
      "parentSessionKey",
      "spawnedBy",
      "completionOwnerSessionKey",
      "usageFamilyKey",
      "forkSourceSessionKey",
    ]) {
      const path = "$." + field;
      db.prepare(
        "UPDATE session_nodes SET entry_json=json_set(entry_json,?,next_id(json_extract(entry_json,?))) WHERE entry_valid=1 AND json_extract(entry_json,?)<>next_id(json_extract(entry_json,?))",
      ).run(path, path, path, path);
    }
    db.exec("UPDATE session_key_contract SET canonical_ready=NULL");
    assert.deepEqual(
      db.prepare("SELECT current_session_id FROM session_nodes ORDER BY current_session_id").all(),
      sessions,
    );
    assert.equal(db.prepare("PRAGMA foreign_key_check").get(), undefined);
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.equal(historyDigest(db, false), expectedHistory, "Session history changed");
    db.exec("COMMIT");
    return sessions.length;
  } finally {
    db.close();
  }
}
