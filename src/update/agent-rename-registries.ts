import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";

// Only use unpublished staging databases. Never edit the live Gateway registry.
export function stageAgentRegistries(db: DatabaseSync, from: string, to: string, knowledge = true) {
  assert(from !== to && [from, to].every((id) => id !== "main" && /^[a-z][a-z0-9_-]*$/.test(id)));
  const oldKey = "agent:" + from;
  const newKey = "agent:" + to;
  const location = (id: string) => "agents/" + id + "/agent/openclaw-agent.sqlite";
  db.exec("BEGIN IMMEDIATE");
  try {
    if (knowledge) {
      assert(
        !db
          .prepare("SELECT 1 FROM knowledge.operations WHERE state IN ('pending','conflict')")
          .get(),
        "Unresolved Knowledge operation",
      );
      assert(
        !db.prepare("SELECT 1 FROM knowledge.bindings WHERE binding=?").get(newKey),
        "Knowledge destination occupied",
      );
      const vault = db
        .prepare(
          "SELECT vault_id,state FROM knowledge.bindings JOIN knowledge.stores USING(vault_id) WHERE binding=?",
        )
        .get(oldKey);
      assert(
        vault?.state === "ready" && typeof vault.vault_id === "string" && vault.vault_id.length > 0,
        "Missing or unready vault",
      );
      assert.equal(
        db
          .prepare("UPDATE knowledge.bindings SET binding=? WHERE binding=? AND vault_id=?")
          .run(newKey, oldKey, vault.vault_id).changes,
        1,
      );
    }
    assert.equal(
      db
        .prepare("UPDATE agent_databases SET agent_id=?,path=? WHERE agent_id=? AND path=?")
        .run(to, location(to), from, location(from)).changes,
      1,
    );
    for (const table of ["session_state_events", "session_state_heads"]) {
      assert(
        !db
          .prepare(
            "SELECT 1 FROM " +
              table +
              " WHERE agent_id=? OR instr(session_key,?)=1 OR ((agent_id IS ?) != (instr(session_key,?)=1))",
          )
          .get(to, newKey + ":", from, oldKey + ":"),
        "Ambiguous session owner",
      );
      db.prepare(
        "UPDATE " + table + " SET agent_id=?,session_key=?||substr(session_key,?) WHERE agent_id=?",
      ).run(to, newKey, oldKey.length + 1, from);
    }
    const created = (id: string) => "created:" + id + ":agent:" + id + ":";
    db.prepare(
      "UPDATE session_state_events SET dedupe_key=?||substr(dedupe_key,?) WHERE agent_id=? AND instr(dedupe_key,?)=1",
    ).run(created(to), created(from).length + 1, to, created(from));
    for (const schema of knowledge ? ["main", "knowledge"] : ["main"]) {
      assert(!db.prepare("PRAGMA " + schema + ".foreign_key_check").get());
      assert.equal(db.prepare("PRAGMA " + schema + ".quick_check").get()?.quick_check, "ok");
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) {
      db.exec("ROLLBACK");
    }
    throw error;
  }
}
