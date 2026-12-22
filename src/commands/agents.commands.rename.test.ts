import { describe, expect, it } from "vitest";
import { planAgentRename } from "./agents.commands.rename.js";

describe("agents rename configuration preview", () => {
  const cfg = {
    agents: {
      entries: {
        main: {},
        architect: { workspace: "/work/designer" },
        peer: {
          subagents: { allowAgents: ["architect"] },
          tools: { agentToAgent: { send: ["architect"] } },
        },
      },
    },
    tools: { agentToAgent: { allow: ["architect"] } },
  };
  it("reports references without changing the configured workspace or roster", () => {
    const snapshot = structuredClone(cfg);
    expect(planAgentRename(cfg, "architect", "designer")).toMatchObject({
      workspace: "/work/designer",
      spawnReferences: ["peer"],
      sendReferences: ["peer"],
      allowedPeer: true,
    });
    expect(cfg).toEqual(snapshot);
  });
  it.each([
    ["main", "primary-helper"],
    ["architect", "main"],
    ["architect", "peer"],
    ["architect", "architect"],
    ["architect", "openclaw"],
    ["architect", "../a"],
    ["absent", "new"],
  ])("refuses %s -> %s", (from, to) => {
    expect(() => planAgentRename(cfg, from, to)).toThrow();
  });
});
