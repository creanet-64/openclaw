import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { convertAgentStore } from "./agent-rename-store.js";

// Minimal, self-contained schema: no profile, application credentials or network.
it.each([false, true])("checks history before committing a rename (corruption: %s)", (corrupt) => {
  const dir = mkdtempSync(join(tmpdir(), "rename-test-"));
  const file = join(dir, "agent.sqlite");
  try {
    const db = new DatabaseSync(file);
    try {
      db.exec(`
 CREATE TABLE schema_meta(meta_key TEXT, schema_version INTEGER, agent_id TEXT);
 INSERT INTO schema_meta VALUES('primary',48,'writer');
 CREATE TABLE session_nodes(session_key TEXT,current_session_id TEXT,entry_json TEXT,entry_valid INTEGER);
 INSERT INTO session_nodes VALUES('agent:writer:a','original','{"forkSourceSessionKey":"agent:writer:b"}',1);
 CREATE TABLE session_windows(session_key TEXT,session_id TEXT,previous_session_id TEXT);
 INSERT INTO session_windows VALUES('agent:writer:a','original','earlier');
 CREATE TABLE session_transcript_archives(session_key TEXT,session_id TEXT,generation INTEGER,archive_blob BLOB,archive_sha256 TEXT);
 INSERT INTO session_transcript_archives VALUES('agent:writer:a','earlier',1,x'0012','hash');
 CREATE TABLE transcript_events(session_id TEXT,seq INTEGER,body TEXT);
 INSERT INTO transcript_events VALUES('original',1,'agent:writer:a');
 CREATE TABLE session_key_contract(canonical_ready INTEGER);
 CREATE TABLE cache_entries(key TEXT);
 `);
      if (corrupt) {
        db.exec(
          "CREATE TRIGGER damage AFTER UPDATE ON session_nodes BEGIN DELETE FROM transcript_events; END",
        );
      }
    } finally {
      db.close();
    }
    const run = () => convertAgentStore(file, "writer", "editor", join(dir, "editor.sqlite"));
    if (corrupt) {
      expect(run).toThrow("Session history changed");
    } else {
      expect(run()).toBe(1);
    }
    const result = new DatabaseSync(file, { readOnly: true });
    try {
      const id = corrupt ? "writer" : "editor";
      expect(result.prepare("SELECT agent_id FROM schema_meta").get()?.agent_id).toBe(id);
      expect(result.prepare("SELECT body FROM transcript_events").get()?.body).toBe(
        "agent:writer:a",
      );
      expect(result.prepare("SELECT * FROM session_nodes").get()).toMatchObject({
        session_key: "agent:" + id + ":a",
        current_session_id: "original",
        entry_json: JSON.stringify({ forkSourceSessionKey: "agent:" + id + ":b" }),
      });
    } finally {
      result.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
