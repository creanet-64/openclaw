import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  readlinkSync,
  chmodSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  realpathSync,
  lstatSync,
  readdirSync,
  unlinkSync,
  linkSync,
} from "node:fs";
import { join, resolve, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { validateAgentIdInput } from "../agents/agent-create.js";
import { resolveStateDir, resolveConfigPath } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.js";
import { moveAgentEntry } from "./agent-rename-config.js";
import { stageCronOwners } from "./agent-rename-cron.js";
import { stageAgentRegistries } from "./agent-rename-registries.js";
import { convertAgentStore } from "./agent-rename-store.js";

const root = resolveStateDir();
const recoveryRoot = join(root, "agent-renames");
const config = join(root, "openclaw.json");
function validPair(from: unknown, to: unknown) {
  return (
    from !== to &&
    [from, to].every((id) => {
      if (typeof id !== "string" || id === "main") {
        return false;
      }
      const parsed = validateAgentIdInput(id);
      return parsed.ok && parsed.agentId === id;
    })
  );
}
const folder = (id: string) => join(root, "agents", id);
const db = (dir: string) => join(dir, "agent", "openclaw-agent.sqlite");
function absent(file: string) {
  assert(!lstatSync(file, { throwIfNoEntry: false }), "Destination occupied");
}
async function hash(file: string) {
  assert(realpathSync(file) === file && lstatSync(file).isFile(), "Not a regular private file");
  const h = createHash("sha256");
  for await (const part of createReadStream(file)) {
    h.update(part);
  }
  return h.digest("hex");
}
// A clean-close receipt belongs to one inode. Never issue or reuse it on a new image.
type Receipt = { digest: string; identity: string } | null;
function identity(file: string) {
  const st = lstatSync(file, { bigint: true });
  assert(st.isFile() && st.nlink === 1n, "Private file required");
  return [st.dev, st.ino, st.size, st.mtimeNs].join(":");
}
async function readReceipt(file: string): Promise<Receipt> {
  const path = file + ".seal";
  if (!present(path)) {
    return null;
  }
  const digest = await hash(path);
  identity(path);
  const data = JSON.parse(readFileSync(path, "utf8"));
  assert(
    typeof data.payload === "string" &&
      createHash("sha256").update(data.payload).digest("hex").slice(0, 16) === data.checksum,
    "Damaged clean-close receipt",
  );
  const proof = JSON.parse(data.payload);
  const id = identity(file);
  assert(
    proof.version === 1 &&
      typeof proof.schemaIdentity === "string" &&
      Number.isSafeInteger(proof.verifiedAt) &&
      "facts" in proof &&
      [proof.dev, proof.ino, proof.size, proof.mtimeNs].join(":") === id,
    "Mismatched clean-close receipt",
  );
  return { digest, identity: id };
}
function receiptFiles(agent: string) {
  return [db(agent), ...resolveRegistries(true)];
}
function readReceipts(agent: string) {
  return Promise.all(receiptFiles(agent).map(readReceipt));
}
async function planReceipts(
  dir: string,
  agent: string,
  receipts: Receipt[],
  restored: string,
  mode: "apply" | "rollback" | "recover",
) {
  const files = receiptFiles(agent);
  assert.equal(receipts.length, files.length);
  const changes: Array<() => void> = [];
  for (const [i, file] of files.entries()) {
    const stamp = receipts[i];
    const live = file + ".seal",
      backup = join(dir, "receipt-" + i);
    if (stamp === null) {
      absent(live);
      absent(backup);
      continue;
    }
    assert(stamp);
    if (mode === "apply" || (mode === "recover" && present(live))) {
      absent(backup);
      assert.deepEqual(await readReceipt(file), stamp);
      if (mode === "apply") {
        changes.push(() => renameSync(live, backup));
      }
      continue;
    }
    absent(live);
    identity(backup);
    assert.equal(await hash(backup), stamp.digest, "Receipt backup modified");
    const original = i === 0 ? db(join(dir, "original")) : join(dir, "prior-" + (i - 1));
    assert.equal(
      identity(present(original) ? original : file),
      stamp.identity,
      "Original database replaced",
    );
    changes.push(() => {
      const destination = i === 0 ? db(restored) : file;
      assert.equal(identity(destination), stamp.identity);
      absent(destination + ".seal");
      renameSync(backup, destination + ".seal");
    });
  }
  return () => {
    for (const change of changes) {
      change();
    }
  };
}
async function checkStore(dir: string) {
  const path = db(dir);
  assert(realpathSync(path) === path && lstatSync(path).nlink === 1, "Expected a private database");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    absent(path + suffix);
  }
  return hash(path);
}
export async function inspectAgentTree(dir: string) {
  assert.equal(realpathSync(dir), dir);
  const base = lstatSync(dir);
  assert(
    base.isDirectory() && lstatSync(join(dir, "agent")).isDirectory(),
    "Agent directory required",
  );
  const digest = createHash("sha256");
  const counts = { directories: 0, files: 0, links: 0 };
  async function visit(path: string): Promise<void> {
    const st = lstatSync(path);
    assert.equal(st.dev, base.dev, "Cross-device entry");
    digest.update(JSON.stringify([path.slice(dir.length), st.mode, st.uid, st.gid, st.ino]));
    if (st.isDirectory()) {
      counts.directories++;
      for (const name of readdirSync(path).toSorted()) {
        const child = join(path, name);
        if (child !== db(dir) && child !== db(dir) + ".seal") {
          await visit(child);
        }
      }
    } else if (st.isSymbolicLink()) {
      const target = readlinkSync(path);
      const resolved = resolve(dirname(path), target);
      const internal = resolved === dir || resolved.startsWith(dir + "/");
      assert(target.startsWith("/") ? !internal : internal, "Link would change meaning");
      digest.update(JSON.stringify(target));
      counts.links++;
    } else {
      assert(st.isFile(), "Special files are not supported");
      digest.update(
        st.size < 65536
          ? createHash("sha256").update(readFileSync(path)).digest("hex")
          : await hash(path),
      );
      counts.files++;
    }
  }
  await visit(dir);
  return { ...counts, digest: digest.digest("hex") };
}
async function locked<T>(run: () => Promise<T>) {
  assert(
    process.platform === "linux" &&
      resolveStateDir() === root &&
      resolveConfigPath() === config &&
      realpathSync(root) === root &&
      lstatSync(root).uid === process.getuid?.() &&
      (lstatSync(root).mode & 0o022) === 0,
    "Private local state directory required",
  );
  // Share the Gateway's maintenance exclusion without opening the database we replace.
  const { acquireGatewayLock } = await import("../infra/gateway-lock.js");
  const owner = await acquireGatewayLock({
    role: "sqlite-maintenance",
    allowInTests: true,
    timeoutMs: 0,
  });
  assert(owner, "Exclusive maintenance ownership required");
  try {
    mkdirSync(recoveryRoot, { recursive: true, mode: 0o700 });
    const st = lstatSync(recoveryRoot);
    assert(st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o077) === 0);
    return await owner.run(run);
  } finally {
    await owner.release();
  }
}
const pending = join(recoveryRoot, "rename.pending");
function present(file: string) {
  return Boolean(lstatSync(file, { throwIfNoEntry: false }));
}
// Keep original bytes for rollback. Only attach copies; reject any live sidecars.
function resolveRegistries(recover = false) {
  const files = [join(root, "state", "openclaw.sqlite")];
  if (present(join(root, "knowledge"))) {
    const registry = join(root, "knowledge", "registry.sqlite");
    assert(recover || present(registry), "Incomplete Knowledge registry");
    files.push(registry);
  }
  return files;
}
// Checkpoint committed frames before freezing the rollback baseline, never unlink sidecars.
async function checkpoint(file: string) {
  absent(file + "-journal");
  if (present(file + ".seal")) {
    await readReceipt(file);
    if (present(file + "-wal")) {
      assert.equal(lstatSync(file + "-wal").size, 0, "Seal with live WAL");
    }
  }
  if (!present(file + "-wal") && !present(file + "-shm")) {
    return;
  }
  assert(present(file + "-wal"), "Orphan SQLite shared memory");
  for (const path of [file, file + "-wal", file + "-shm"]) {
    if (present(path)) {
      assert(lstatSync(path).nlink === 1);
      await hash(path);
    }
  }
  const handle = new DatabaseSync(file);
  try {
    const result = handle.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    assert(
      result?.busy === 0 && result.log === 0 && result.checkpointed === 0,
      "SQLite checkpoint busy or incomplete",
    );
  } finally {
    handle.close();
  }
  await fingerprint(file);
}
type Stamp = { before: string; after: string };
async function fingerprint(path: string) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    absent(path + suffix);
  }
  assert.equal(lstatSync(path).nlink, 1);
  return hash(path);
}
async function prepareRegistries(dir: string, from: string, to: string) {
  const registryPaths = resolveRegistries();
  const before = await Promise.all(registryPaths.map(fingerprint));
  const staged = registryPaths.map((file, i) => {
    const path = join(dir, "next-" + i);

    copyFileSync(file, path);
    const st = lstatSync(file),
      out = lstatSync(path);
    assert(st.uid === out.uid && st.gid === out.gid);
    chmodSync(path, st.mode & 0o777);
    return path;
  });
  assert(staged[0]);
  const conn = new DatabaseSync(staged[0]);
  try {
    if (staged[1]) {
      conn.prepare("ATTACH ? AS knowledge").run(staged[1]);
    }
    stageAgentRegistries(conn, from, to, Boolean(staged[1]));
    stageCronOwners(conn, from, to);
  } finally {
    conn.close();
  }
  return Promise.all(
    staged.map(async (file, i) => {
      const prior = before[i];
      assert(prior);
      return { before: prior, after: await fingerprint(file) };
    }),
  );
}
// Each publication replaces one entire file. A retry can see only the old or the new image.
async function planRegistries(
  dir: string,
  stamps: Stamp[],
  mode: "apply" | "rollback" | "recover",
) {
  const registryPaths = resolveRegistries(mode === "recover");
  assert.equal(stamps.length, registryPaths.length);
  const changes: Array<() => void> = [];
  for (const [i, file] of registryPaths.entries()) {
    const stamp = stamps[i];
    assert(stamp, "Missing registry fingerprint");
    const current = present(file) ? await fingerprint(file) : null;
    const prior = join(dir, "prior-" + i);
    if (mode === "recover" && current === stamp.before) {
      continue;
    }
    if (mode === "apply") {
      absent(prior);
      assert.equal(current, stamp.before);
      const next = join(dir, "next-" + i);
      assert.equal(await fingerprint(next), stamp.after);
      changes.push(() => {
        renameSync(file, prior);
        renameSync(next, file);
      });
      continue;
    }
    if (current !== null || mode !== "recover") {
      assert.equal(current, stamp.after, "Registry changed");
    }
    if (current === null) {
      for (const suffix of ["-wal", "-shm", "-journal", ".seal"]) {
        absent(file + suffix);
      }
    }
    assert.equal(await fingerprint(prior), stamp.before, "Registry backup changed");
    changes.push(() => renameSync(prior, file));
  }
  return () => {
    for (const change of changes) {
      change();
    }
  };
}
async function recoverPending(requested: string) {
  const checksum = await hash(pending);
  const m = JSON.parse(readFileSync(pending, "utf8"));
  assert(m.version === 5 && validPair(m.from, m.to));
  const dir = resolve(m.dir);
  assert(
    dirname(dir) === recoveryRoot &&
      /^[0-9a-f-]{36}$/.test(dir.slice(recoveryRoot.length + 1)) &&
      realpathSync(dir) === dir,
  );
  const manifest = join(dir, checksum + ".json");
  assert(
    requested === "pending" || resolve(requested) === manifest,
    "Another migration is pending",
  );
  assert.equal(await hash(manifest), checksum);
  const old = folder(m.from),
    next = folder(m.to),
    saved = join(dir, "original"),
    discard = join(dir, "rolled-back");
  assert(present(old) !== present(next), "Ambiguous agent directories");
  const live = present(old) ? old : next;
  assert.deepEqual(await inspectAgentTree(live), m.tree, "Tree changed during interruption");
  const liveHash = present(db(live)) ? await checkStore(live) : null;
  const cfgHash = await hash(config);
  assert(
    cfgHash === m.cfgBefore || cfgHash === m.cfgAfter,
    "Configuration changed during interruption",
  );
  assert(
    liveHash === null || liveHash === m.before || liveHash === m.after,
    "Database changed during interruption",
  );
  if (cfgHash !== m.cfgBefore) {
    assert.equal(await hash(join(dir, "original.json")), m.cfgBefore);
  }
  const restoreReceipts = await planReceipts(dir, live, m.receipts, old, "recover");
  const restore = await planRegistries(dir, m.registries, "recover");
  if (liveHash !== m.before) {
    assert.equal(await checkStore(saved), m.before, "Original database unavailable");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      absent(db(live) + suffix);
    }
    if (liveHash === m.after) {
      absent(db(discard));
      mkdirSync(join(discard, "agent"), { recursive: true, mode: 0o700 });
      assert.equal(realpathSync(join(discard, "agent")), join(discard, "agent"));
      renameSync(db(live), db(discard));
    }
    renameSync(db(saved), db(live));
  }
  if (live !== old) {
    renameSync(next, old);
  }
  if (cfgHash !== m.cfgBefore) {
    renameSync(join(dir, "original.json"), config);
  }
  restore();
  restoreReceipts();
  assert.deepEqual(await readReceipts(old), m.receipts);
  assert.equal(await checkStore(old), m.before);
  assert.equal(await hash(config), m.cfgBefore);
  unlinkSync(pending);
  return { restored: m.from, recovered: true };
}
function switchState(
  oldDir: string,
  retained: string,
  stage: string,
  newDir: string,
  nextConfig: string,
) {
  absent(newDir);
  absent(retained);
  mkdirSync(join(retained, "agent"), { recursive: true, mode: 0o700 });
  renameSync(oldDir, newDir);
  try {
    renameSync(db(newDir), db(retained));
    try {
      renameSync(db(stage), db(newDir));
      try {
        renameSync(nextConfig, config);
      } catch (error) {
        renameSync(db(newDir), db(stage));
        throw error;
      }
    } catch (error) {
      renameSync(db(retained), db(newDir));
      throw error;
    }
  } catch (error) {
    renameSync(newDir, oldDir);
    throw error;
  }
}
export function renameOffline(from: string, to: string, workspace: string) {
  return locked(async () => {
    assert(!present(pending), "Interrupted migration: run agents rename --rollback pending");
    assert(validPair(from, to), "Invalid agent pair");
    absent(folder(to));
    const cfg = moveAgentEntry(JSON.parse(readFileSync(config, "utf8")), from, to, workspace, root);
    delete cfg.meta;
    for (const file of [db(folder(from)), ...resolveRegistries()]) {
      await checkpoint(file);
    }
    const tree = await inspectAgentTree(folder(from));
    const before = await checkStore(folder(from)),
      cfgBefore = await hash(config);
    const dir = join(recoveryRoot, randomUUID());
    mkdirSync(dir, { mode: 0o700 });
    const stage = join(dir, "candidate");
    mkdirSync(join(stage, "agent"), { recursive: true, mode: 0o700 });
    copyFileSync(db(folder(from)), db(stage));
    const sessions = convertAgentStore(db(stage), from, to, db(folder(to)));
    const originalStat = lstatSync(db(folder(from)));
    const copyStat = lstatSync(db(stage));
    assert(
      originalStat.uid === copyStat.uid && originalStat.gid === copyStat.gid,
      "Database owner mismatch",
    );
    chmodSync(db(stage), originalStat.mode & 0o777);
    const generated = join(dir, "generated");
    mkdirSync(generated, { mode: 0o700 });
    const entrypoint = process.argv[1];
    assert(entrypoint, "CLI entrypoint required");
    const result = spawnSync(
      process.execPath,
      [...process.execArgv, entrypoint, "config", "patch", "--stdin"],
      {
        env: {
          HOME: generated,
          PATH: process.env.PATH,
          OPENCLAW_SKIP_CRON: "1",
          OPENCLAW_SKIP_CHANNELS: "1",
        },
        input: JSON.stringify(cfg),
        encoding: "utf8",
        timeout: 90000,
      },
    );
    if (result.status !== 0) {
      throw new Error("Staging config patch failed");
    }
    const next = join(generated, ".openclaw", "openclaw.json");
    const staged: OpenClawConfig = JSON.parse(readFileSync(next, "utf8"));
    delete staged.meta;
    assert(isDeepStrictEqual(staged, cfg), "Staged configuration changed unrelated settings");
    copyFileSync(config, join(dir, "original.json"));
    const stamp = {
      version: 5,
      receipts: await readReceipts(folder(from)),
      registries: await prepareRegistries(dir, from, to),
      tree,
      dir,
      from,
      to,
      before,
      after: await checkStore(stage),
      cfgBefore,
      cfgAfter: await hash(next),
      sessions,
    };
    const data = JSON.stringify(stamp);
    const manifest = join(dir, createHash("sha256").update(data).digest("hex") + ".json");
    writeFileSync(manifest, data, { flag: "wx", mode: 0o600, flush: true });
    assert.equal(await checkStore(folder(from)), before);
    assert.equal(await hash(config), cfgBefore);
    assert.deepEqual(await inspectAgentTree(folder(from)), tree, "Tree changed during migration");
    const publish = await planRegistries(dir, stamp.registries, "apply");
    const park = await planReceipts(dir, folder(from), stamp.receipts, folder(from), "apply");
    linkSync(manifest, pending);
    park();
    publish();
    switchState(folder(from), join(dir, "original"), stage, folder(to), next);
    unlinkSync(pending);
    return { from, to, sessions, manifest, tree };
  });
}
export function rollbackOffline(file: string) {
  return locked(async () => {
    if (present(pending)) {
      return recoverPending(file);
    }
    assert(file !== "pending", "No pending migration");
    const path = resolve(file),
      dir = dirname(path);
    assert(
      dirname(dir) === recoveryRoot &&
        /^[0-9a-f-]{36}$/.test(dir.slice(recoveryRoot.length + 1)) &&
        realpathSync(path) === path,
      "Invalid manifest path",
    );
    assert.equal(path, join(dir, (await hash(path)) + ".json"), "Manifest mismatch");
    const m = JSON.parse(readFileSync(path, "utf8"));
    assert(m.version === 5 && m.dir === dir && validPair(m.from, m.to));
    const orig = join(dir, "original"),
      cfg = join(dir, "original.json");
    assert.equal(await checkStore(orig), m.before, "Backup changed");
    assert.equal(await hash(cfg), m.cfgBefore, "Original config changed");
    assert.equal(await checkStore(folder(m.to)), m.after, "Agent changed after migration");
    assert.equal(await hash(config), m.cfgAfter, "Configuration changed after migration");
    assert.deepEqual(await inspectAgentTree(folder(m.to)), m.tree, "Tree changed after migration");
    const publish = await planRegistries(dir, m.registries, "rollback");
    const restoreReceipts = await planReceipts(
      dir,
      folder(m.to),
      m.receipts,
      folder(m.from),
      "rollback",
    );
    linkSync(path, pending);
    publish();
    switchState(folder(m.to), join(dir, "rolled-back"), orig, folder(m.from), cfg);
    restoreReceipts();
    assert.deepEqual(await readReceipts(folder(m.from)), m.receipts);
    unlinkSync(pending);
    return { restored: m.from };
  });
}
