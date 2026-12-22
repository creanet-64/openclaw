import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { loadCronRows, rowToCronJob, upsertCronJobRow } from "../cron/store/row-codec.js";

// Persist through the scheduler codec so a changed definition invalidates stale grants.
export function stageCronOwners(db: DatabaseSync, from: string, to: string) {
  const key = (value: string) => {
    assert(!value.startsWith("agent:" + to + ":"), "Destination already referenced by a job");
    return value.startsWith("agent:" + from + ":")
      ? "agent:" + to + ":" + value.slice(from.length + 7)
      : value;
  };
  for (const { store_key: store } of db.prepare("SELECT DISTINCT store_key FROM cron_jobs").all()) {
    assert(typeof store === "string");
    for (const row of loadCronRows(db, store)) {
      const job = rowToCronJob(row, JSON.parse(row.job_json));
      assert(job, "Unreadable job");
      const original = JSON.stringify(job);
      for (const ref of [job, job.owner]) {
        if (!ref) {
          continue;
        }
        assert(ref.agentId !== to, "Destination already owns a job");
        if (ref.agentId === from) {
          ref.agentId = to;
        }
        if (ref.sessionKey) {
          ref.sessionKey = key(ref.sessionKey);
        }
      }
      if (JSON.stringify(job) === original) {
        continue;
      }
      assert(!job.state.runningAtMs, "Job still running");
      const result = upsertCronJobRow(db, store, job, row.sort_order);
      assert.deepEqual(result.schedule, job.schedule);
      assert.deepEqual(result.delivery, job.delivery);
      assert.deepEqual(result.payload, job.payload);
    }
  }
}
