import { expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ompExtension, { integrationDirectory } from "../omp-extension/index.ts";

mock.module("@oh-my-pi/pi-coding-agent", () => ({ VERSION: "18.11.3-rc.1" }));

type Handler = (...args: unknown[]) => unknown;

function installReporter(handlers: Map<string, Handler>): void {
  const pi = { on: (event: string, handler: Handler) => handlers.set(event, handler) } as unknown as Parameters<typeof ompExtension>[0];
  ompExtension(pi);
}

test("a quiet startup reports idle until a turn starts", async () => {
  const previousInstanceId = process.env.AOE_INSTANCE_ID;
  const previousPane = process.env.TMUX_PANE;
  const instanceId = `native-status-${process.pid}-${randomUUID()}`;
  const reportPath = path.join(integrationDirectory(process.getuid(), instanceId), "integration-agent-of-empires.omp.json");
  const handlers = new Map<string, Handler>();
  type StatusReport = {
    schema_version: number;
    instance_id: string;
    provider_version: string;
    provider_session_id: string;
    writer_pid: number;
    revision: number;
    status: string;
    reply_keys: string[];
    prompt: unknown;
  };
  const waitForStatus = async (status: string, afterRevision: number): Promise<StatusReport> => {
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        const report = JSON.parse(readFileSync(reportPath, "utf8")) as StatusReport;
        if (report.status === status && report.revision > afterRevision) return report;
      } catch { /* The next atomic snapshot may not exist yet. */ }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`native ${status} snapshot was not published`);
  };
  try {
    process.env.AOE_INSTANCE_ID = instanceId;
    delete process.env.TMUX_PANE;
    installReporter(handlers);
    await handlers.get("session_start")?.({}, {
      agent: { kind: "main" },
      isIdle: () => true,
      sessionManager: { getSessionId: () => "provider-session" },
      ui: { onTerminalInput: () => () => {} },
    });
    const started = JSON.parse(readFileSync(reportPath, "utf8")) as StatusReport;
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
    expect(started).toMatchObject({
      schema_version: 1,
      instance_id: instanceId,
      provider_version: "18.11.3-rc.1",
      provider_session_id: "provider-session",
      writer_pid: process.pid,
      revision: 0,
      status: "idle",
      reply_keys: ["F12"],
      prompt: null,
    });
    handlers.get("agent_start")?.();
    const running = await waitForStatus("running", started.revision);
    handlers.get("agent_end")?.({});
    const finished = await waitForStatus("idle", running.revision);
    expect([running.revision, finished.revision]).toEqual([started.revision + 1, running.revision + 1]);
  } finally {
    const shutdown = handlers.get("session_shutdown");
    if (shutdown) await Promise.resolve(shutdown());
    if (previousInstanceId === undefined) delete process.env.AOE_INSTANCE_ID;
    else process.env.AOE_INSTANCE_ID = previousInstanceId;
    if (previousPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = previousPane;
    rmSync(path.dirname(reportPath), { recursive: true, force: true });
  }
});

test("a same-PID subagent cannot overwrite the mounted root report or session id", async () => {
  const previousInstanceId = process.env.AOE_INSTANCE_ID;
  const previousIntegrationDir = process.env.AOE_INTEGRATION_DIR;
  const previousSource = process.env.AOE_SESSION_SOURCE;
  const previousPane = process.env.TMUX_PANE;
  const instanceId = `mounted-${process.pid}-${randomUUID()}`;
  const launchId = randomUUID();
  const scratch = mkdtempSync(path.join(tmpdir(), "aoe-omp-mounted-"));
  const dir = path.join(scratch, instanceId);
  const snapshotPath = path.join(dir, "integration-agent-of-empires.omp.json");
  const sessionIdPath = path.join(dir, `session_id.${launchId}`);
  const root = new Map<string, Handler>();
  const child = new Map<string, Handler>();
  const ui = { onTerminalInput: () => () => {} };
  try {
    process.env.AOE_INSTANCE_ID = instanceId;
    process.env.AOE_INTEGRATION_DIR = dir;
    process.env.AOE_SESSION_SOURCE = launchId;
    delete process.env.TMUX_PANE;
    installReporter(root);
    installReporter(child);
    await root.get("session_start")?.({}, {
      agent: { kind: "main" },
      isIdle: () => false,
      sessionManager: { getSessionId: () => "provider-session" },
      ui,
    });
    const running = readFileSync(snapshotPath, "utf8");
    expect(JSON.parse(running)).toMatchObject({
      launch_id: launchId, provider_session_id: "provider-session", writer_pid: process.pid, status: "running",
    });
    // The host can read sidecars written by a rootful sandbox.
    expect(statSync(sessionIdPath).mode & 0o777).toBe(0o644);
    expect(statSync(snapshotPath).mode & 0o777).toBe(0o644);

    await child.get("session_start")?.({}, {
      agent: { kind: "sub", depth: 0 },
      isIdle: () => true,
      sessionManager: { getSessionId: () => "child-session" },
      ui,
    });
    child.get("agent_start")?.({});
    child.get("agent_end")?.({});
    await child.get("session_shutdown")?.();
    expect(readFileSync(snapshotPath, "utf8")).toBe(running);
    expect(readFileSync(sessionIdPath, "utf8")).toBe("provider-session");

    await root.get("session_shutdown")?.();
    expect(readFileSync(sessionIdPath, "utf8")).toBe("provider-session");
    expect(existsSync(snapshotPath)).toBe(false);
  } finally {
    await child.get("session_shutdown")?.();
    await root.get("session_shutdown")?.();
    if (previousInstanceId === undefined) delete process.env.AOE_INSTANCE_ID;
    else process.env.AOE_INSTANCE_ID = previousInstanceId;
    if (previousIntegrationDir === undefined) delete process.env.AOE_INTEGRATION_DIR;
    else process.env.AOE_INTEGRATION_DIR = previousIntegrationDir;
    if (previousSource === undefined) delete process.env.AOE_SESSION_SOURCE;
    else process.env.AOE_SESSION_SOURCE = previousSource;
    if (previousPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = previousPane;
    rmSync(scratch, { recursive: true, force: true });
  }
});
