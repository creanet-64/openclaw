import assert from "node:assert/strict";
import { join, sep } from "node:path";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import type { OpenClawConfig } from "../config/types.js";

// Change only exact agent references. A dormant target grant must not become active.
export function renameReferences(source: OpenClawConfig, from: string, to: string) {
  const cfg = structuredClone(source);
  function rewrite(ids?: string[]) {
    if (!ids) {
      return;
    }
    for (const [index, id] of ids.entries()) {
      if (id === "*") {
        continue;
      }
      assert(/^[a-z0-9_-]+$/.test(id) && id !== to, "Ambiguous or pre-existing agent grant");
      if (id === from) {
        ids[index] = to;
      }
    }
  }
  rewrite(cfg.tools?.agentToAgent?.allow);
  for (const entry of Object.values(cfg.agents?.entries ?? {})) {
    rewrite(entry.subagents?.allowAgents);
    rewrite(entry.tools?.agentToAgent?.send);
  }
  for (const route of cfg.bindings ?? []) {
    assert(route.agentId.toLowerCase() !== to, "Destination already routed");
    if (route.agentId === from) {
      route.agentId = to;
    } else {
      assert(route.agentId.toLowerCase() !== from, "Noncanonical route");
    }
  }
  return cfg;
}

export function moveAgentEntry(
  source: OpenClawConfig,
  from: string,
  to: string,
  workspace: string,
  state: string,
) {
  const cfg = renameReferences(source, from, to);
  const entries = cfg.agents?.entries;
  assert(entries && Object.hasOwn(entries, from) && !Object.hasOwn(entries, to), "Invalid roster");
  const entry = entries[from];
  assert(entry, "Missing source");
  const src = join(state, "agents", from);
  const dst = join(state, "agents", to);
  const explicit = entry.agentDir !== undefined;
  if (explicit) {
    assert(resolveAgentDir(source, from) === join(src, "agent"), "Nonstandard agent store");
  }
  for (const id of Object.keys(entries)) {
    const path = id === from ? workspace : resolveAgentWorkspaceDir(source, id);
    for (const dir of [src, dst]) {
      assert(path !== dir && !path.startsWith(dir + sep), "Workspace overlaps agent directory");
      if (id !== from) {
        const other = resolveAgentDir(source, id);
        assert(other !== dir && !other.startsWith(dir + sep), "Shared agent directory");
      }
    }
  }
  entries[to] = {
    ...entry,
    workspace: entry.workspace ?? workspace,
    ...(explicit ? { agentDir: join(dst, "agent") } : {}),
  };
  delete entries[from];
  return cfg;
}
