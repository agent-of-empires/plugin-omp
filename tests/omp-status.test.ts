import { expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import ompExtension, { integrationDirectory } from "../omp-extension/index.ts";

mock.module("@oh-my-pi/pi-coding-agent", () => ({ VERSION: "18.17.0" }));

type Report = {
  schema_version: number; instance_id: string; provider_session_id: string; writer_pid: number;
  status: string; prompt: { kind: string; id: string } | null; revision: number; reply_keys: string[];
};
const questions = [{ id: "choice", question: "Choose", options: [{ label: "one" }] }];

type Broker = { resolve: (approvalId: string, answer: "once" | "deny") => boolean };

async function withReporter(run: (reporter: {
  emit: (event: string, value?: unknown, ctx?: unknown) => unknown;
  ui: { askDialog: (questions: typeof questions) => Promise<unknown>; approve: (approval: { compact: string }) => Promise<unknown> };
  native: { askDialog: unknown; approve: unknown };
  asks: PromiseWithResolvers<undefined>[];
  approvals: PromiseWithResolvers<boolean>[];
  change: (action: () => unknown) => Promise<Report>;
  input: (data: string) => unknown;
  replyFile: string;
}) => Promise<void>, broker?: Broker): Promise<void> {
  const previousInstance = process.env.AOE_INSTANCE_ID;
  const instance = `status-${process.pid}-${randomUUID()}`;
  const file = path.join(integrationDirectory(process.getuid(), instance), "integration-agent-of-empires.omp.json");
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const asks: PromiseWithResolvers<undefined>[] = [];
  const approvals: PromiseWithResolvers<boolean>[] = [];
  let terminalInput: ((data: string) => unknown) | undefined;
  const ui = {
    onTerminalInput: (handler: (data: string) => unknown) => { terminalInput = handler; return () => {}; },
    askDialog: async () => { const pending = Promise.withResolvers<undefined>(); asks.push(pending); return pending.promise; },
    approve: async () => { const pending = Promise.withResolvers<boolean>(); approvals.push(pending); return pending.promise; },
  };
  const native = { askDialog: ui.askDialog, approve: ui.approve };
  try {
    process.env.AOE_INSTANCE_ID = instance;
    const pi = { on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler) } as unknown as Parameters<typeof ompExtension>[0];
    ompExtension(pi);
    await handlers.get("session_start")!({}, {
      agent: { kind: "main" },
      isIdle: () => false,
      sessionManager: { getSessionId: () => "status-session" },
      ui,
      ...(broker ? { resolveToolApproval: (id: string, answer: "once" | "deny") => broker.resolve(id, answer) } : {}),
    });
    await run({
      emit: (event, value = {}, ctx) => handlers.get(event)?.(value, ctx), ui, native, asks, approvals,
      input: data => terminalInput?.(data),
      replyFile: path.join(path.dirname(file), "integration-agent-of-empires.omp.reply.json"),
      change: async action => {
        const before = statSync(file).ino;
        await action();
        for (let attempt = 0; attempt < 100; attempt++) {
          if (statSync(file).ino !== before) return JSON.parse(readFileSync(file, "utf8"));
          // Poll the real asynchronous filesystem publication; fake timers cannot advance it.
          await Bun.sleep(10);
        }
        throw new Error("status report was not refreshed");
      },
    });
  } finally {
    await handlers.get("session_shutdown")?.();
    if (previousInstance === undefined) delete process.env.AOE_INSTANCE_ID;
    else process.env.AOE_INSTANCE_ID = previousInstance;
    rmSync(path.dirname(file), { recursive: true, force: true });
  }
}

test("the built-in ask tool reports waiting until its question closes", async () => {
  await withReporter(async ({ emit, change }) => {
    const waiting = await change(() => emit("tool_execution_start", {
      type: "tool_execution_start", toolCallId: "ask-1", toolName: "ask",
      args: { questions },
    }));
    expect(waiting).toMatchObject({ status: "waiting", prompt: null });
    // A question still holds the session waiting when the turn reports an end.
    expect((await change(() => emit("agent_end"))).status).toBe("waiting");
    expect(await change(() => emit("tool_execution_end", {
      type: "tool_execution_end", toolCallId: "ask-1", toolName: "ask",
      result: {}, isError: false,
    }))).toMatchObject({ status: "idle", prompt: null });
  });
});

test("nonterminal ends keep automatic continuations and background work running", async () => {
  await withReporter(async ({ emit, change }) => {
    for (const end of [{ willContinue: true }, { willContinue: true, awaitingAsyncWork: true }]) {
      expect((await change(() => emit("agent_end", end))).status).toBe("running");
    }
    expect((await change(() => emit("agent_end"))).status).toBe("idle");
  });
});

test("a real question stays waiting across starts and closes to the settled activity", async () => {
  await withReporter(async ({ emit, ui, asks, change }) => {
    let dialog!: Promise<unknown>;
    const waiting = await change(() => { dialog = ui.askDialog(questions); });
    expect(waiting).toMatchObject({ status: "waiting", prompt: { kind: "question" } });
    expect(await change(() => emit("agent_start"))).toEqual(waiting);
    expect(await change(() => emit("agent_end"))).toEqual(waiting);
    expect(await change(async () => { asks[0]!.resolve(undefined); await dialog; })).toMatchObject({ status: "idle", prompt: null });
  });
});

test("nonreplyable native approvals stay waiting even at an agent end", async () => {
  await withReporter(async ({ emit, ui, approvals, change }) => {
    let dialog!: Promise<unknown>;
    expect(await change(() => { dialog = ui.approve({ compact: "Native approval" }); })).toMatchObject({ status: "waiting", prompt: null });
    expect((await change(() => emit("agent_end"))).status).toBe("waiting");
    expect(await change(async () => { approvals[0]!.resolve(false); await dialog; })).toMatchObject({ status: "idle", prompt: null });
  });
});

const approvalRequested = (approvalId: string, overrides: Record<string, unknown> = {}) => ({
  type: "tool_approval_requested", sessionId: "status-session", approvalId, toolCallId: `call-${approvalId}`,
  toolName: "bash", reason: "run echo hi", prompt: { compact: "run echo hi", full: "run echo hi" }, answerable: true,
  ...overrides,
});
const approvalResolved = (approvalId: string, approved: boolean) => ({
  type: "tool_approval_resolved", sessionId: "status-session", approvalId, toolCallId: `call-${approvalId}`,
  toolName: "bash", approved, by: "extension",
});
const approvalReply = (report: Report, choice: "allow" | "deny", promptId: string) => ({
  schema_version: 1, instance_id: report.instance_id, provider_session_id: report.provider_session_id,
  writer_pid: report.writer_pid, revision: report.revision, prompt_id: promptId, response_id: randomUUID(),
  response: { kind: "approval", choice },
});

test("OMP 19 broker approvals publish, resolve once, and close the prompt", async () => {
  const resolved: [string, string][] = [];
  await withReporter(async ({ emit, native, ui, change, input, replyFile }) => {
    // A proxied OMP 19 UI would not surface an assignment; the broker path must leave it alone.
    expect(ui.askDialog).toBe(native.askDialog);
    expect(ui.approve).toBe(native.approve);
    const waiting = await change(() => emit("tool_approval_requested", approvalRequested("appr-1")));
    expect(waiting).toMatchObject({
      status: "waiting",
      reply_keys: ["F12"],
      prompt: { kind: "approval", id: "appr-1", title: "run echo hi", allow_always: false },
    });
    writeFileSync(replyFile, JSON.stringify(approvalReply(waiting, "allow", "appr-1")), { mode: 0o600 });
    expect(input("\u001b[24~")).toEqual({ consume: true });
    expect(resolved).toEqual([["appr-1", "once"]]);
    expect(await change(() => emit("tool_approval_resolved", approvalResolved("appr-1", true))))
      .toMatchObject({ status: "running", prompt: null });
  }, { resolve: (approvalId, answer) => { resolved.push([approvalId, answer]); return true; } });
});

test("OMP 19 broker denials map to deny and stale revisions are rejected", async () => {
  const resolved: [string, string][] = [];
  await withReporter(async ({ emit, change, input, replyFile }) => {
    const waiting = await change(() => emit("tool_approval_requested", approvalRequested("appr-2")));
    writeFileSync(replyFile, JSON.stringify({ ...approvalReply(waiting, "deny", "appr-2"), revision: waiting.revision - 1 }), { mode: 0o600 });
    expect(input("\u001b[24~")).toBeUndefined();
    expect(resolved).toEqual([]);
    writeFileSync(replyFile, JSON.stringify(approvalReply(waiting, "deny", "appr-2")), { mode: 0o600 });
    expect(input("\u001b[24~")).toEqual({ consume: true });
    expect(resolved).toEqual([["appr-2", "deny"]]);
  }, { resolve: (approvalId, answer) => { resolved.push([approvalId, answer]); return true; } });
});

test("switching away from an active session reports the new session's idle state and approvals", async () => {
  await withReporter(async ({ emit, change, ui }) => {
    const switched = await change(() => emit("session_switch",
      { type: "session_switch", reason: "new", previousSessionFile: "/tmp/old-session" },
      { isIdle: () => true, sessionManager: { getSessionId: () => "status-session-2" }, ui }));
    expect(switched).toMatchObject({ provider_session_id: "status-session-2", status: "idle", prompt: null });
    const waiting = await change(() => emit("tool_approval_requested",
      approvalRequested("appr-new", { sessionId: "status-session-2" })));
    expect(waiting).toMatchObject({ status: "waiting", prompt: { id: "appr-new" } });
    expect(waiting.revision).toBe(switched.revision + 1);
  }, { resolve: () => true });
});

test("OMP 19 unanswerable approvals wait without a prompt and concurrent ones publish in order", async () => {
  const resolved: string[] = [];
  await withReporter(async ({ emit, change }) => {
    const blocked = await change(() => emit("tool_approval_requested", approvalRequested("appr-3", { answerable: false })));
    expect(blocked).toMatchObject({ status: "waiting", prompt: null });
    expect(await change(() => emit("agent_end"))).toMatchObject({ status: "waiting", prompt: null });
    const answerable = await change(() => emit("tool_approval_requested", approvalRequested("appr-3-b")));
    expect(answerable).toMatchObject({ status: "waiting", prompt: { id: "appr-3-b" } });
    expect(await change(() => emit("tool_approval_resolved", approvalResolved("appr-3-b", true))))
      .toMatchObject({ status: "waiting", prompt: null });
    expect(await change(() => emit("tool_approval_resolved", approvalResolved("appr-3", false))))
      .toMatchObject({ status: "idle", prompt: null });

    const first = await change(() => emit("tool_approval_requested", approvalRequested("appr-4")));
    const queued = await change(() => emit("tool_approval_requested", approvalRequested("appr-5")));
    expect(queued).toEqual(first);
    const second = await change(() => emit("tool_approval_resolved", approvalResolved("appr-4", true)));
    expect(second).toMatchObject({ status: "waiting", prompt: { id: "appr-5" } });
    expect(second.revision).toBe(first.revision + 1);
    expect(await change(() => emit("tool_approval_resolved", approvalResolved("appr-5", true))))
      .toMatchObject({ status: "idle", prompt: null });
    expect(resolved).toEqual([]);
  }, { resolve: approvalId => { resolved.push(approvalId); return true; } });
});
