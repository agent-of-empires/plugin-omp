import { expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TranscriptForwarder } from "../omp-worker/index.mjs";
import ompExtension, { integrationDirectory, messageText, TranscriptCollector, truncateUtf8, TRANSCRIPT_TURN_PREFIX } from "../omp-extension/index.ts";

mock.module("@oh-my-pi/pi-coding-agent", () => ({ VERSION: "19.5.1" }));

test("collects one turn's user prompt, assistant prose and finished tools in order", () => {
  const collector = new TranscriptCollector();
  collector.onMessageEnd({ role: "user", content: [{ type: "text", text: "Fix the test" }] });
  collector.onMessageEnd({ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "I will look." }] });
  collector.onToolStart({ toolCallId: "call-1", toolName: "read", args: { path: "a.ts" } });
  collector.onToolEnd({ toolCallId: "call-1", toolName: "read", result: { content: [{ type: "text", text: "file text" }] }, isError: false });
  collector.onToolStart({ toolCallId: "call-2", toolName: "bash", args: { command: "false" } });
  collector.onToolEnd({ toolCallId: "call-2", toolName: "bash", result: { content: [{ type: "text", text: "exit 1" }] }, isError: true });
  collector.onMessageEnd({ role: "assistant", content: [{ type: "text", text: "Done." }] });

  const turn = collector.finishTurn();
  expect(turn?.entries).toEqual([
    { kind: "user", text: "Fix the test" },
    { kind: "agent", text: "I will look." },
    { kind: "tool", id: "call-1", name: "read", args_preview: '{"path":"a.ts"}', content: "file text" },
    { kind: "tool", id: "call-2", name: "bash", args_preview: '{"command":"false"}', content: "exit 1", failed: true },
    { kind: "agent", text: "Done." },
  ]);
  expect(collector.finishTurn()).toBeNull();
});

test("a user message after the turn opened is ignored, and empty turns finish as null", () => {
  const collector = new TranscriptCollector();
  expect(collector.finishTurn()).toBeNull();
  collector.onMessageEnd({ role: "assistant", content: [{ type: "text", text: "Answer" }] });
  collector.onMessageEnd({ role: "user", content: "later prompt" });
  expect(collector.finishTurn()?.entries).toEqual([{ kind: "agent", text: "Answer" }]);
});

test("entries respect the host's size, entry and total limits", () => {
  const collector = new TranscriptCollector();
  collector.onMessageEnd({ role: "user", content: "x".repeat(70_000) });
  collector.onToolEnd({ toolCallId: "t", toolName: "big", result: "y".repeat(70_000), isError: false });
  for (let index = 0; index < 200; index++) collector.onMessageEnd({ role: "assistant", content: [{ type: "text", text: `message ${index}` }] });
  const entries = collector.finishTurn()!.entries;
  expect(entries.length).toBeLessThanOrEqual(127);
  expect(Buffer.byteLength((entries[0] as { text: string }).text)).toBeLessThanOrEqual(65_536);
  const total = entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0);
  expect(total).toBeLessThanOrEqual(1_048_576 + 127 * 128);
  expect(collector.finishTurn()).toBeNull();
});

test("the final assistant answer survives the entry limit", () => {
  const collector = new TranscriptCollector();
  collector.onMessageEnd({ role: "user", content: "start" });
  for (let index = 0; index < 200; index++) {
    collector.onToolStart({ toolCallId: `call-${index}`, toolName: "read", args: { index } });
    collector.onToolEnd({ toolCallId: `call-${index}`, toolName: "read", result: "ok", isError: false });
  }
  collector.onMessageEnd({ role: "assistant", content: [{ type: "text", text: "final answer" }] });
  const entries = collector.finishTurn()!.entries;
  expect(entries.length).toBeLessThanOrEqual(127);
  expect(entries[0]).toEqual({ kind: "user", text: "start" });
  expect(entries.at(-1)).toEqual({ kind: "agent", text: "final answer" });
});

test("the final assistant answer survives the 1 MiB total limit", () => {
  const collector = new TranscriptCollector();
  collector.onMessageEnd({ role: "user", content: "start" });
  for (let index = 0; index < 20; index++) {
    collector.onToolStart({ toolCallId: `call-${index}`, toolName: "read", args: {} });
    collector.onToolEnd({ toolCallId: `call-${index}`, toolName: "read", result: "y".repeat(64_000), isError: false });
  }
  collector.onMessageEnd({ role: "assistant", content: [{ type: "text", text: "final answer" }] });
  const entries = collector.finishTurn()!.entries;
  const total = entries.reduce((sum, entry) => sum + Buffer.byteLength((entry as { text?: string }).text ?? (entry as { content?: string }).content ?? "", "utf8"), 0);
  expect(total).toBeLessThanOrEqual(1_048_576);
  expect(entries[0]).toEqual({ kind: "user", text: "start" });
  expect(entries.at(-1)).toEqual({ kind: "agent", text: "final answer" });
});

test("evicts the oldest tool entry before an earlier assistant entry", () => {
  const collector = new TranscriptCollector();
  collector.onMessageEnd({ role: "user", content: "start" });
  collector.onMessageEnd({ role: "assistant", content: [{ type: "text", text: "plan" }] });
  for (let index = 0; index < 125; index++) {
    collector.onToolStart({ toolCallId: `call-${index}`, toolName: "read", args: { index } });
    collector.onToolEnd({ toolCallId: `call-${index}`, toolName: "read", result: "ok", isError: false });
  }
  collector.onMessageEnd({ role: "assistant", content: [{ type: "text", text: "final answer" }] });
  const entries = collector.finishTurn()!.entries;
  expect(entries.length).toBe(127);
  expect(entries[0]).toEqual({ kind: "user", text: "start" });
  expect(entries[1]).toEqual({ kind: "agent", text: "plan" });
  expect(entries.filter(entry => entry.kind === "tool")).toHaveLength(124);
  expect(entries.at(-1)).toEqual({ kind: "agent", text: "final answer" });
});

test("truncateUtf8 keeps a valid string within the byte budget", () => {
  const cut = truncateUtf8("aé😀b", 5);
  expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(5);
  expect(cut.startsWith("aé")).toBe(true);
  expect(truncateUtf8("A\uFFFDx", 4)).toBe("A\uFFFD");
  expect(truncateUtf8("\uFFFD\uFFFD", 3)).toBe("\uFFFD");
  expect(messageText([{ type: "text", text: "one" }, { type: "image", data: "x" }, { type: "text", text: "two" }])).toBe("one\ntwo");
});

test("a finished OMP turn is written beside the status report", async () => {
  const previousInstanceId = process.env.AOE_INSTANCE_ID;
  const previousPane = process.env.TMUX_PANE;
  const instanceId = `transcript-${process.pid}-${randomUUID()}`;
  const dir = integrationDirectory(process.getuid(), instanceId);
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const pi = { on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler) } as unknown as Parameters<typeof ompExtension>[0];
  try {
    process.env.AOE_INSTANCE_ID = instanceId;
    delete process.env.TMUX_PANE;
    ompExtension(pi);
    await handlers.get("session_start")?.({}, {
      agent: { kind: "main" },
      isIdle: () => true,
      sessionManager: { getSessionId: () => "provider-session" },
      ui: { onTerminalInput: () => () => {} },
    });
    handlers.get("agent_start")?.();
    handlers.get("message_end")?.({ message: { role: "user", content: "hello" } });
    handlers.get("agent_start")?.();
    handlers.get("message_end")?.({ message: { role: "assistant", content: [{ type: "text", text: "hi there" }] } });
    handlers.get("agent_end")?.({ willContinue: true });
    handlers.get("agent_end")?.({});

    let turnFile: string | undefined;
    for (let attempt = 0; attempt < 50 && !turnFile; attempt++) {
      try {
        turnFile = readdirSync(dir).find(name => name.startsWith(TRANSCRIPT_TURN_PREFIX) && name.endsWith(".json"));
      } catch { /* directory not written yet */ }
      if (!turnFile) await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(turnFile).toBeDefined();
    const written = JSON.parse(readFileSync(path.join(dir, turnFile!), "utf8")) as { turn_id: string; entries: unknown[] };
    expect(written.turn_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(written.entries).toEqual([
      { kind: "user", text: "hello" },
      { kind: "agent", text: "hi there" },
    ]);
  } finally {
    const shutdown = handlers.get("session_shutdown");
    if (shutdown) await Promise.resolve(shutdown());
    if (previousInstanceId === undefined) delete process.env.AOE_INSTANCE_ID;
    else process.env.AOE_INSTANCE_ID = previousInstanceId;
    if (previousPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = previousPane;
    rmSync(dir, { recursive: true, force: true });
  }
});

// A test-only hooks root. The worker's forwarder must never scan the shared
// `/tmp/aoe-hooks-<uid>` root, where it would delete other sessions' turns.
function startExtension(instanceId: string) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const pi = { on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler) } as unknown as Parameters<typeof ompExtension>[0];
  const root = mkdtempSync(path.join(tmpdir(), "aoe-hooks-"));
  chmodSync(root, 0o700);
  const dir = path.join(root, instanceId);
  const previousIntegrationDir = process.env.AOE_INTEGRATION_DIR;
  process.env.AOE_INTEGRATION_DIR = dir;
  const restoreIntegrationDir = () => {
    if (previousIntegrationDir === undefined) delete process.env.AOE_INTEGRATION_DIR;
    else process.env.AOE_INTEGRATION_DIR = previousIntegrationDir;
  };
  return { handlers, pi, dir, root, restoreIntegrationDir };
}

async function startSession(handlers: Map<string, (...args: unknown[]) => unknown>) {
  await handlers.get("session_start")?.({}, {
    agent: { kind: "main" },
    isIdle: () => true,
    sessionManager: { getSessionId: () => "provider-session" },
    ui: { onTerminalInput: () => () => {} },
  });
}

function emitTurn(handlers: Map<string, (...args: unknown[]) => unknown>, text: string) {
  handlers.get("agent_start")?.();
  handlers.get("message_end")?.({ message: { role: "user", content: "hello" } });
  handlers.get("agent_start")?.();
  handlers.get("message_end")?.({ message: { role: "assistant", content: [{ type: "text", text }] } });
  handlers.get("agent_end")?.({});
}

test("turn stamps stay ordered across a writer restart", async () => {
  const previousInstanceId = process.env.AOE_INSTANCE_ID;
  const previousPane = process.env.TMUX_PANE;
  const instanceId = `transcript-restart-${process.pid}-${randomUUID()}`;
  const { handlers, pi, dir, root, restoreIntegrationDir } = startExtension(instanceId);
  const oldName = `${TRANSCRIPT_TURN_PREFIX}9999999999999-old.json`;
  try {
    process.env.AOE_INSTANCE_ID = instanceId;
    delete process.env.TMUX_PANE;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(path.join(dir, oldName), JSON.stringify({ turn_id: "old", entries: [{ kind: "user", text: "earlier" }] }));
    ompExtension(pi);
    await startSession(handlers);
    emitTurn(handlers, "new turn");

    let newName: string | undefined;
    for (let attempt = 0; attempt < 100 && !newName; attempt++) {
      newName = readdirSync(dir).find(name => name.startsWith(TRANSCRIPT_TURN_PREFIX) && name !== oldName && name.endsWith(".json"));
      if (!newName) await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(newName).toBeDefined();
    const oldStamp = Number(/^transcript-turn\.(\d+)-/.exec(oldName)![1]);
    const newStamp = Number(/^transcript-turn\.(\d+)-/.exec(newName!)![1]);
    expect(newStamp).toBeGreaterThan(oldStamp);

    // The worker must forward the older turn first, even though the wider new
    // stamp sorts before the old one as a string.
    const newTurn = JSON.parse(readFileSync(path.join(dir, newName!), "utf8")) as { turn_id: string };
    const forwarded: string[] = [];
    const forwarder = new TranscriptForwarder({
      root,
      call: async (_method: string, params: unknown) => {
        forwarded.push((params as { turn_id: string }).turn_id);
        return { appended: true, last_seq: 1 };
      },
    });
    await forwarder.poll();
    expect(forwarded).toEqual(["old", newTurn.turn_id]);
  } finally {
    const shutdown = handlers.get("session_shutdown");
    if (shutdown) await Promise.resolve(shutdown());
    restoreIntegrationDir();
    if (previousInstanceId === undefined) delete process.env.AOE_INSTANCE_ID;
    else process.env.AOE_INSTANCE_ID = previousInstanceId;
    if (previousPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = previousPane;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a turn stays pending when the seed leaves no safe stamp above it", async () => {
  const previousInstanceId = process.env.AOE_INSTANCE_ID;
  const previousPane = process.env.TMUX_PANE;
  const instanceId = `transcript-stamp-limit-${process.pid}-${randomUUID()}`;
  const { handlers, pi, dir, root, restoreIntegrationDir } = startExtension(instanceId);
  const seeded = `${TRANSCRIPT_TURN_PREFIX}9007199254740991-old.json`;
  try {
    process.env.AOE_INSTANCE_ID = instanceId;
    delete process.env.TMUX_PANE;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(path.join(dir, seeded), JSON.stringify({ turn_id: "old", entries: [{ kind: "user", text: "earlier" }] }));
    ompExtension(pi);
    await startSession(handlers);
    emitTurn(handlers, "unsafe stamp");
    await new Promise(resolve => setTimeout(resolve, 100));
    // A repeated stamp would forward turns by id, not by order, so nothing is written.
    expect(readdirSync(dir).filter(name => name.startsWith(TRANSCRIPT_TURN_PREFIX))).toEqual([seeded]);
  } finally {
    const shutdown = handlers.get("session_shutdown");
    if (shutdown) await Promise.resolve(shutdown());
    restoreIntegrationDir();
    if (previousInstanceId === undefined) delete process.env.AOE_INSTANCE_ID;
    else process.env.AOE_INSTANCE_ID = previousInstanceId;
    if (previousPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = previousPane;
    rmSync(root, { recursive: true, force: true });
  }
});

test("shutdown retries a turn whose write failed", async () => {
  const previousInstanceId = process.env.AOE_INSTANCE_ID;
  const previousPane = process.env.TMUX_PANE;
  const instanceId = `transcript-shutdown-${process.pid}-${randomUUID()}`;
  const { handlers, pi, dir, root, restoreIntegrationDir } = startExtension(instanceId);
  try {
    process.env.AOE_INSTANCE_ID = instanceId;
    delete process.env.TMUX_PANE;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    ompExtension(pi);
    await startSession(handlers);
    // A directory that is not 0700 makes the turn write fail, so the turn stays pending.
    chmodSync(dir, 0o500);
    emitTurn(handlers, "unsaved turn");
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(readdirSync(dir).filter(name => name.startsWith(TRANSCRIPT_TURN_PREFIX))).toEqual([]);
    chmodSync(dir, 0o700);

    await handlers.get("session_shutdown")?.();
    const names = readdirSync(dir).filter(name => name.startsWith(TRANSCRIPT_TURN_PREFIX));
    expect(names).toHaveLength(1);
    const written = JSON.parse(readFileSync(path.join(dir, names[0]!), "utf8")) as { entries: unknown[] };
    expect(written.entries.at(-1)).toEqual({ kind: "agent", text: "unsaved turn" });
  } finally {
    // Stop the heartbeat even when an assertion failed, or it writes the turn back into the removed directory.
    const shutdown = handlers.get("session_shutdown");
    if (shutdown) await Promise.resolve(shutdown());
    restoreIntegrationDir();
    if (previousInstanceId === undefined) delete process.env.AOE_INSTANCE_ID;
    else process.env.AOE_INSTANCE_ID = previousInstanceId;
    if (previousPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = previousPane;
    rmSync(root, { recursive: true, force: true });
  }
});
