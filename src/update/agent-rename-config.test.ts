import { it, expect } from "vitest";
import { moveAgentEntry, renameReferences } from "./agent-rename-config.js";
const cfg = {
  agents: {
    entries: {
      peer: {
        name: "old",
        subagents: { allowAgents: ["old", "peer"] },
        tools: { agentToAgent: { send: ["old"] } },
      },
    },
  },
  bindings: [{ agentId: "old", match: { channel: "discord", accountId: "old" } }],
  tools: { agentToAgent: { allow: ["old", "peer"] } },
};
it("preserves route selectors and unrelated names and order", () => {
  const out = renameReferences(cfg, "old", "new");
  expect(out.bindings).toEqual([
    { agentId: "new", match: { channel: "discord", accountId: "old" } },
  ]);
  expect(out.agents?.entries?.peer).toEqual({
    name: "old",
    subagents: { allowAgents: ["new", "peer"] },
    tools: { agentToAgent: { send: ["new"] } },
  });
  expect(out.tools?.agentToAgent?.allow).toEqual(["new", "peer"]);
  expect(renameReferences(out, "new", "old")).toEqual(cfg);
  expect(cfg.bindings[0].agentId).toBe("old");
});
it.each(["new", "New", "n*"])("refuses ambiguous grants %s", (id) => {
  expect(() =>
    renameReferences({ ...cfg, tools: { agentToAgent: { allow: [id] } } }, "old", "new"),
  ).toThrow();
});

it.each(["coding", "minimal", "full", "messaging"] as const)(
  "preserves %s with independently located workspace",
  (profile) => {
    const input = {
      agents: {
        entries: {
          writer: { workspace: "/data/équipe A", agentDir: "/data/runtime/agents/writer/agent" },
        },
      },
      tools: { profile },
      plugins: { enabled: true },
      cron: { enabled: true },
    };
    const out = moveAgentEntry(input, "writer", "editor", "/data/équipe A", "/data/runtime");
    expect(out).toEqual({
      ...input,
      agents: {
        entries: {
          editor: { workspace: "/data/équipe A", agentDir: "/data/runtime/agents/editor/agent" },
        },
      },
    });
  },
);
it("pins the existing implicit workspace without adding an agentDir", () => {
  expect(
    moveAgentEntry(
      { agents: { entries: { writer: {} } } },
      "writer",
      "editor",
      "/data/preserved",
      "/data/runtime",
    ).agents?.entries,
  ).toEqual({ editor: { workspace: "/data/preserved" } });
});
it("refuses an affected peer workspace", () => {
  expect(() =>
    moveAgentEntry(
      { agents: { entries: { writer: {}, peer: { workspace: "/data/agents/writer/nested" } } } },
      "writer",
      "editor",
      "/projects/docs",
      "/data",
    ),
  ).toThrow("Workspace overlaps");
});
it("rejects a store outside the managed layout before moving anything", () => {
  expect(() =>
    moveAgentEntry(
      { agents: { entries: { writer: { agentDir: "/data/unmanaged" } } } },
      "writer",
      "editor",
      "/projects/docs",
      "/data",
    ),
  ).toThrow("Nonstandard");
});
