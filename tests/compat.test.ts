import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { expect, it, vi } from "vitest";
import { PaseoCompat, type IpcPort } from "../server/paseo-compat";

function port() {
  const events = new EventEmitter();
  const sent: Record<string, unknown>[] = [];
  const value: IpcPort = {
    on: (_e, fn) => {
      events.on("message", fn);
    },
    off: (_e, fn) => {
      events.off("message", fn);
    },
    send: (m, cb) => {
      sent.push(m as Record<string, unknown>);
      cb(null);
    },
  };
  const respond = (
    index: number,
    type: string,
    extra: Record<string, unknown> = {},
  ) => {
    const request = JSON.parse(sent[index].data as string).message;
    events.emit("message", {
      type: "paseo_frame",
      isBinary: false,
      data: JSON.stringify({
        type: "session",
        message: { type, payload: { requestId: request.requestId, ...extra } },
      }),
    });
  };
  return { value, events, sent, respond };
}
it("correlates reversed replies without interfering with the host session", async () => {
  const p = port();
  const bridge = new PaseoCompat(p.value);
  const first = bridge.request("first.request", {}, "first.response");
  const second = bridge.request("second.request", {}, "second.response");
  p.respond(1, "second.response", { value: 2 });
  p.respond(0, "first.response", { value: 1 });
  expect((await first).value).toBe(1);
  expect((await second).value).toBe(2);
  bridge.dispose();
  expect(p.sent).toHaveLength(2);
  expect(p.events.listenerCount("message")).toBe(0);
});
it("accepts a newer daemon identity and propagates RPC permission errors", async () => {
  const p = port();
  const bridge = new PaseoCompat(p.value);
  const version = bridge.identity();
  p.respond(0, "daemon.get_status.response", {
    serverId: "test",
    version: "0.15.2",
  });
  await expect(version).resolves.toEqual({
    serverId: "test",
    version: "0.15.2",
  });
  const write = bridge.setLabel("w", "task:done", "emerald", true);
  p.respond(1, "rpc_error", { error: "Permission denied" });
  await expect(write).rejects.toThrow("Permission denied");
  bridge.dispose();
});
it("writes the native workspace pin frame and returns its timestamp", async () => {
  const p = port();
  const bridge = new PaseoCompat(p.value);
  const pin = bridge.setPinned("workspace-1", true);
  expect(JSON.parse(p.sent[0].data as string).message).toMatchObject({
    type: "workspace.pin.set.request",
    workspaceId: "workspace-1",
    pinned: true,
  });
  p.respond(0, "workspace.pin.set.response", {
    workspaceId: "workspace-1",
    accepted: true,
    pinnedAt: "2026-09-24T01:02:03.000Z",
    error: null,
  });
  await expect(pin).resolves.toBe("2026-09-24T01:02:03.000Z");
  bridge.dispose();
});
it("rejects a native pin response that the daemon declined", async () => {
  const p = port();
  const bridge = new PaseoCompat(p.value);
  const pin = bridge.setPinned("workspace-1", true);
  p.respond(0, "workspace.pin.set.response", {
    workspaceId: "workspace-1",
    accepted: false,
    pinnedAt: null,
    error: "Workspace not found",
  });
  await expect(pin).rejects.toThrow("Workspace not found");
  bridge.dispose();
});
it("rejects a pin response for another workspace", async () => {
  const p = port();
  const bridge = new PaseoCompat(p.value);
  const pin = bridge.setPinned("workspace-1", false);
  p.respond(0, "workspace.pin.set.response", {
    workspaceId: "workspace-2",
    accepted: true,
    pinnedAt: null,
    error: null,
  });
  await expect(pin).rejects.toThrow("workspace mismatch");
  bridge.dispose();
});
it("inspects and restores a native workspace through the host session", async () => {
  const p = port();
  const bridge = new PaseoCompat(p.value);
  const inspection = bridge.checkRestore("w");
  expect(JSON.parse(p.sent[0].data as string).message).toMatchObject({
    type: "workspace.recovery.inspect.request",
    workspaceId: "w",
  });
  p.respond(0, "workspace.recovery.inspect.response", {
    state: { kind: "recoverable", workspaceId: "w", action: "restore" },
  });
  await inspection;
  const restore = bridge.restore("w");
  expect(JSON.parse(p.sent[1].data as string).message).toMatchObject({
    type: "workspace.recovery.restore.request",
    workspaceId: "w",
  });
  p.respond(1, "workspace.recovery.restore.response", {
    workspaceId: "w",
    accepted: true,
    error: null,
  });
  await restore;
  bridge.dispose();
});
it("rejects an unavailable native recovery before sending a restore", async () => {
  const p = port();
  const bridge = new PaseoCompat(p.value);
  const inspection = bridge.checkRestore("w");
  p.respond(0, "workspace.recovery.inspect.response", {
    state: {
      kind: "unavailable",
      workspaceId: "w",
      message: "Workspace directory is missing",
    },
  });
  await expect(inspection).rejects.toThrow("archive-recovery-unavailable");
  expect(p.sent).toHaveLength(1);
  bridge.dispose();
});
it.each([
  { workspaceId: "other", accepted: true, error: null },
  { workspaceId: "w", accepted: false, error: null },
  { workspaceId: "w", accepted: true, error: "Recovery failed" },
])(
  "rejects an unsuccessful or mismatched native restore response",
  async (response) => {
    const p = port();
    const bridge = new PaseoCompat(p.value);
    const restore = bridge.restore("w");
    p.respond(0, "workspace.recovery.restore.response", response);
    await expect(restore).rejects.toThrow();
    bridge.dispose();
  },
);
it("keeps the plugin session connected while a call scope opens and closes", async () => {
  const p = port();
  const bridge = new PaseoCompat(p.value);
  const change = vi.fn();
  bridge.onChange(change);
  const pending = bridge.invoke("workboard.bootstrap", {});
  p.events.emit("message", {
    type: "paseo_frame",
    callScopeId: "call",
    isBinary: false,
    data: JSON.stringify({
      type: "session",
      message: { type: "status", payload: { status: "server_info" } },
    }),
  });
  p.events.emit("message", { type: "paseo_close", callScopeId: "call" });
  p.respond(0, "plugin.rpc.invoke.response", { output: true });
  await expect(pending).resolves.toBe(true);
  expect(change).not.toHaveBeenCalled();
  bridge.dispose();
});
it("bootstraps with the plugin API that outlives the calling handler", async () => {
  const bridge = new PaseoCompat(port().value);
  const handle = vi.fn();
  const server = {
    handle,
    paseo: { id: "plugin" },
  } as unknown as PluginServerContext;
  const bootstrap = bridge.installBootstrap(server);
  const [rpc, handler] = handle.mock.calls[0];
  vi.spyOn(bridge, "identity").mockResolvedValue({
    serverId: "host",
    version: "0.23.0",
  });
  vi.spyOn(bridge, "invoke").mockImplementation(async (method, input) => {
    expect(method).toBe(rpc.name);
    return handler(input, { paseo: { id: "caller" } });
  });
  expect(() => handler({ nonce: "other" })).toThrow("installation mismatch");
  await expect(bootstrap()).resolves.toBe(server.paseo);
  bridge.dispose();
});
it("rejects a closed session request and resumes only after the host restores its session", async () => {
  const p = port();
  const bridge = new PaseoCompat(p.value);
  const events: string[] = [];
  bridge.onChange((type) => events.push(type));
  const pending = bridge.request("old", {}, "reply");
  p.events.emit("message", { type: "paseo_close" });
  await expect(pending).rejects.toThrow("disconnected");
  // The host DaemonClient owns hello/reconnect. The bridge observes its new server_info.
  p.events.emit("message", {
    type: "paseo_frame",
    data: JSON.stringify({
      type: "session",
      message: { type: "status", payload: { status: "server_info" } },
    }),
  });
  const next = bridge.request("new", {}, "reply");
  p.respond(1, "reply", { ok: true });
  expect(await next).toMatchObject({ ok: true });
  expect(events).toEqual(["disconnected", "connected"]);
  expect(p.sent).toHaveLength(2);
  bridge.dispose();
});
it("rejects pending operations on disposal without closing the shared IPC session", async () => {
  const p = port();
  const bridge = new PaseoCompat(p.value);
  const pending = bridge.request("read", {}, "response");
  bridge.dispose();
  await expect(pending).rejects.toThrow("closed");
  expect(p.sent).toHaveLength(1);
});
it("preserves the provider subagent identity and projected timestamps across raw RPC", async () => {
  const p = port();
  const bridge = new PaseoCompat(p.value);
  const listed = bridge.subagents("parent");
  expect(JSON.parse(p.sent[0].data as string).message).toMatchObject({
    type: "agent.provider_subagents.list.request",
    parentAgentId: "parent",
    includeArchived: true,
  });
  p.respond(0, "agent.provider_subagents.list.response", {
    parentAgentId: "parent",
    error: null,
    subagents: [
      {
        id: "child",
        title: "Worker",
        status: "completed",
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-02T00:00:00.000Z",
        archivedAt: "2026-08-03T00:00:00.000Z",
        toolCallId: null,
      },
    ],
  });
  await expect(listed).resolves.toEqual([
    {
      id: "child",
      title: "Worker",
      status: "completed",
      updatedAt: "2026-08-02T00:00:00.000Z",
      archivedAt: "2026-08-03T00:00:00.000Z",
    },
  ]);

  const read = bridge.subagentTimeline("parent", "child");
  const page = read({ direction: "tail", limit: 200 });
  expect(JSON.parse(p.sent[1].data as string).message).toMatchObject({
    type: "agent.provider_subagents.timeline.get.request",
    parentAgentId: "parent",
    subagentId: "child",
    direction: "tail",
    limit: 200,
  });
  p.respond(1, "agent.provider_subagents.timeline.get.response", {
    parentAgentId: "parent",
    subagentId: "child",
    provider: "workboard-fixture",
    direction: "tail",
    epoch: "epoch-1",
    projection: "projected",
    startCursor: null,
    endCursor: null,
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 0, maxSeq: 2, nextSeq: 3 },
    hasOlder: false,
    hasNewer: false,
    error: null,
    rows: [
      {
        timestamp: "2026-08-02T00:00:00.000Z",
        seq: 2,
        seqStart: 2,
        seqEnd: 2,
        sourceSeqRanges: [],
        item: { type: "assistant_message" },
      },
    ],
  });
  await expect(page).resolves.toMatchObject({
    projection: "projected",
    entries: [
      {
        timestamp: "2026-08-02T00:00:00.000Z",
        item: { type: "assistant_message" },
      },
    ],
  });
  bridge.dispose();
});

it("requires a stored root timeline for every parent in the connected home", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "workboard-history-"));
  const file = path.join(home, "paseo.db");
  const bridge = new PaseoCompat(port().value);
  vi.stubEnv("PASEO_HOME", home);
  try {
    writeFileSync(path.join(home, "server-id"), "fixture-host\n");
    expect(await bridge.hasStoredHistory("other-host", ["stored"])).toBe(false);
    await expect(
      bridge.hasStoredHistory("fixture-host", ["stored"]),
    ).rejects.toThrow();
    expect(existsSync(file)).toBe(false);
    const db = new DatabaseSync(file);
    try {
      await expect(
        bridge.hasStoredHistory("fixture-host", ["stored"]),
      ).rejects.toThrow();
      db.exec(`CREATE TABLE timeline_scopes(agent_id TEXT, subagent_id TEXT);
        INSERT INTO timeline_scopes VALUES ('stored', NULL), ('partial', 'child');`);
      expect(await bridge.hasStoredHistory("fixture-host", ["stored"])).toBe(
        true,
      );
      expect(
        await bridge.hasStoredHistory("fixture-host", ["stored", "partial"]),
      ).toBe(false);
      expect(await bridge.hasStoredHistory("fixture-host", ["legacy"])).toBe(
        false,
      );
    } finally {
      db.close();
    }
  } finally {
    vi.unstubAllEnvs();
    bridge.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});
