import { lstatSync } from "node:fs";
import { validateAgentIdInput } from "../agents/agent-create.js";
import {
  listAgentEntries,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  tryResolveLegacyCompatibilityAgentId,
} from "../agents/agent-scope.js";
import { CliArgumentError } from "../cli/expected-cli-error.js";
import { listRouteBindings } from "../config/bindings.js";
import type { OpenClawConfig } from "../config/types.js";
import { defaultRuntime as runtime, writeRuntimeJson } from "../runtime.js";
import { requireValidConfig } from "./config-validation.js";

type Options = {
  from?: string;
  to?: string;
  dryRun?: boolean;
  rollback?: string;
  json?: boolean;
};

export function planAgentRename(cfg: OpenClawConfig, from: string, to: string) {
  for (const id of [from, to]) {
    const parsed = validateAgentIdInput(id);
    if (!parsed.ok || parsed.agentId !== id || id === "main") {
      throw new CliArgumentError("Use canonical, non-reserved IDs other than main.");
    }
  }
  const agents = listAgentEntries(cfg);
  if (!agents.some((agent) => agent.id === from)) {
    throw new CliArgumentError("Source agent not configured.");
  }
  if (from === tryResolveLegacyCompatibilityAgentId(cfg)) {
    throw new CliArgumentError("The default agent cannot be renamed.");
  }
  if (agents.some((agent) => agent.id === to)) {
    throw new CliArgumentError("Destination agent already configured.");
  }
  return {
    scope: "configuration-only",
    dryRun: true,
    from,
    to,
    workspace: resolveAgentWorkspaceDir(cfg, from),
    sourceDir: resolveAgentDir(cfg, from),
    targetDir: resolveAgentDir(cfg, to),
    bindings: listRouteBindings(cfg).filter((binding) => binding.agentId === from).length,
    allowedPeer: cfg.tools?.agentToAgent?.allow?.includes(from) ?? false,
    spawnReferences: agents
      .filter((agent) => agent.subagents?.allowAgents?.includes(from))
      .map((agent) => agent.id),
    sendReferences: agents
      .filter((agent) => agent.tools?.agentToAgent?.send?.includes(from))
      .map((agent) => agent.id),
  };
}

export async function agentsRenameCommand(opts: Options) {
  if (opts.rollback !== undefined) {
    if (opts.from || opts.to || opts.dryRun) {
      throw new CliArgumentError("--rollback cannot be combined with IDs or --dry-run.");
    }
    const { rollbackOffline } = await import("../update/agent-rename-offline.js");
    const result = await rollbackOffline(opts.rollback);
    if (opts.json) {
      writeRuntimeJson(runtime, result);
    } else {
      runtime.log("Restored: " + result.restored);
    }
    return;
  }
  if (!opts.from || !opts.to) {
    throw new CliArgumentError("Usage: openclaw agents rename <from> <to> [--dry-run]");
  }
  const cfg = await requireValidConfig(runtime, { observe: false });
  if (!cfg) {
    return;
  }
  const plan = planAgentRename(cfg, opts.from, opts.to);
  if (lstatSync(plan.targetDir, { throwIfNoEntry: false })) {
    throw new CliArgumentError("Destination directory already exists.");
  }
  if (!opts.dryRun) {
    const { renameOffline } = await import("../update/agent-rename-offline.js");
    const result = await renameOffline(opts.from, opts.to, plan.workspace);
    if (opts.json) {
      writeRuntimeJson(runtime, result);
    } else {
      runtime.log("Rollback manifest: " + result.manifest);
    }
    return;
  }
  if (opts.json) {
    writeRuntimeJson(runtime, plan);
    return;
  }
  runtime.log(
    [
      "Configuration preview only. No session or database migration performed.",
      plan.from + " -> " + plan.to,
      "Preserve workspace: " + plan.workspace,
      "Routing bindings: " + plan.bindings,
      "Peer allowlist: " + plan.allowedPeer,
      "Spawn references: " + plan.spawnReferences.join(", "),
      "Send references: " + plan.sendReferences.join(", "),
    ].join("\n"),
  );
}
