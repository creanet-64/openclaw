import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, expect } from "vitest";
import { stageAgentRegistries } from "../../../src/update/agent-rename-registries.js";
import { createKnowledgeService } from "./service.js";
import { hostApi, toolContext, useTestTempDirs } from "./test-support.js";
const dirs = useTestTempDirs();
// Recreate the service between phases to avoid consulting a cached binding.
it("reopens exactly the same private records after five rebindings and inverses", async () => {
  const base = dirs.make("knowledge-rename-");
  const old = ["main", "red", "green", "blue", "black", "yellow"];
  const next = ["main", "a1", "a2", "a3", "a4", "a5"];
  async function inspect(agents: string[], write = false) {
    const stops: Array<() => Promise<void>> = [];
    const { api, stateRoot } = hostApi(base, {
      agents,
      policy: { operatorRead: true, writesEnabled: true },
      extra: { registerService: (s: any) => stops.push(() => s.stop()) },
    });
    const service = createKnowledgeService(api);
    try {
      for (const [i, id] of agents.entries()) {
        const ctx = toolContext(api, id);
        const title = "Marker " + old[i];
        if (write) {
          await service.save_page(
            { requestId: randomUUID(), title, type: "note", body: title + " body." },
            ctx,
          );
        }
        expect((await service.records_detail({}, ctx)).records.map((r) => r.title)).toEqual([
          title,
        ]);
      }
      return stateRoot;
    } finally {
      for (const stop of stops) {
        await stop();
      }
    }
  }
  const root = await inspect(old, true);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE agent_databases(agent_id TEXT PRIMARY KEY,path TEXT); CREATE TABLE session_state_events(agent_id TEXT,session_key TEXT,dedupe_key TEXT); CREATE TABLE session_state_heads(agent_id TEXT,session_key TEXT)",
    );
    for (const id of old) {
      db.prepare("INSERT INTO agent_databases VALUES(?,?)").run(
        id,
        "agents/" + id + "/agent/openclaw-agent.sqlite",
      );
    }
    for (const [a, b] of [
      [old, next],
      [next, old],
    ]) {
      db.prepare("ATTACH ? AS knowledge").run(join(root, "registry.sqlite"));
      for (let i = 1; i < a.length; i++) {
        stageAgentRegistries(db, a[i], b[i]);
      }
      db.exec("DETACH knowledge");
      await inspect(b);
    }
  } finally {
    db.close();
  }
}, 90000);
