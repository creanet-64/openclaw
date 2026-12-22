import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectAgentTree } from "./agent-rename-offline.js";

describe.runIf(process.platform === "linux")("offline agent tree", () => {
  let base: string;
  let agent: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "rename-agent-"));
    agent = join(base, "source");
    mkdirSync(join(agent, "agent"), { recursive: true });
    mkdirSync(join(agent, "empty"));
    writeFileSync(join(agent, "épreuve"), "test", { mode: 0o600 });
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });
  it("preserves nested files and links without dereferencing their targets", async () => {
    symlinkSync("épreuve", join(agent, "relative"));
    symlinkSync(join(base, "external"), join(agent, "link"));
    const before = await inspectAgentTree(agent);
    expect(before).toMatchObject({ directories: 3, files: 1, links: 2 });
    writeFileSync(join(base, "external"), "changed outside");
    const destination = join(base, "destination");
    renameSync(agent, destination);
    expect(await inspectAgentTree(destination)).toEqual(before);
  });
  it("detects permission and content changes", async () => {
    const file = join(agent, "épreuve");
    const before = await inspectAgentTree(agent);
    chmodSync(file, 0o640);
    expect(await inspectAgentTree(agent)).not.toEqual(before);
    chmodSync(file, 0o600);
    writeFileSync(file, "edit");
    expect(await inspectAgentTree(agent)).not.toEqual(before);
  });
  it("refuses an absolute self-reference", async () => {
    symlinkSync(join(agent, "empty"), join(agent, "bad"));
    await expect(inspectAgentTree(agent)).rejects.toThrow("Link would change meaning");
  });
  it("refuses a symlink in place of the agent database directory", async () => {
    renameSync(join(agent, "agent"), join(agent, "other"));
    symlinkSync("other", join(agent, "agent"));
    await expect(inspectAgentTree(agent)).rejects.toThrow("Agent directory required");
  });
});
