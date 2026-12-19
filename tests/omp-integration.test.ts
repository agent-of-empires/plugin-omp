import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import ompExtension, { ensurePrivateDirectories, integrationDirectory, integrationPaths, keymapKeys, nativeApprovalKey, observeApproval, observeAskDialog, sessionIdLeaf, usesMountedIntegrationDirectory, validateReply } from "../omp-extension/index.ts";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const questions = [{ id: "q1", question: "Choose", options: [{ label: "one" }, { label: "two" }] }];
const answer = { kind: "submit" as const, results: [{ id: "q1", question: "Choose", options: ["one", "two"], multi: false, selectedOptions: ["two"], timedOut: false }] };
const snapshot = {
  schema_version: 1 as const,
  instance_id: "instance-a",
  provider_session_id: "session-a",
  provider_version: "18.10.4",
  writer_pid: 123,
  revision: 7,
  status: "waiting" as const,
  reply_keys: ["F12"],
  prompt: { kind: "question" as const, id: "prompt-a", title: "Choose", questions },
};
const validReply = {
  schema_version: 1,
  instance_id: "instance-a",
  provider_session_id: "session-a",
  writer_pid: 123,
  revision: 7,
  prompt_id: "prompt-a",
  response_id: "7d442dd2-7b10-4cc4-9207-123456789abc",
  response: { kind: "question", answers: [{ id: "q1", selected_options: ["two"] }] },
};

test("external question answer closes only the child dialog and returns a native submit result", async () => {
  let accept!: (value: typeof answer) => boolean;
  let nativeSettled = false;
  let closed = false;
  const parent = new AbortController();
  const dialog = observeAskDialog((_questions, options) => {
    const { promise, reject } = Promise.withResolvers<typeof answer | undefined>();
    options?.signal?.addEventListener("abort", () => {
      nativeSettled = true;
      reject(new Error("AbortError"));
    }, { once: true });
    return promise;
  }, {
    open(_id, _questions, submit) { accept = submit as (value: typeof answer) => boolean; },
    close() { closed = true; },
  });
  const result = dialog(questions, { signal: parent.signal });
  expect(accept(answer)).toBe(true);
  expect(await result).toEqual(answer);
  expect(nativeSettled).toBe(true);
  expect(parent.signal.aborted).toBe(false);
  expect(closed).toBe(true);
  expect(accept(answer)).toBe(false);
});

test("native question completion and cancellation win over a later sidebar answer", async () => {
  for (const nativeResult of [answer, undefined]) {
    let accept!: (value: typeof answer) => boolean;
    const dialog = observeAskDialog(async () => nativeResult, {
      open(_id, _questions, submit) { accept = submit as (value: typeof answer) => boolean; },
      close() {},
    });
    await expect(dialog(questions)).resolves.toEqual(nativeResult);
    expect(accept(answer)).toBe(false);
  }
});
test("outer tool cancellation propagates into the native dialog", async () => {
  let childSignal: AbortSignal | undefined;
  const parent = new AbortController();
  const dialog = observeAskDialog((_questions, options) => {
    childSignal = options?.signal;
    const { promise, resolve } = Promise.withResolvers<typeof answer | undefined>();
    childSignal?.addEventListener("abort", () => resolve(undefined), { once: true });
    return promise;
  }, { open() {}, close() {} });
  const result = dialog(questions, { signal: parent.signal });
  parent.abort();
  await expect(result).resolves.toBeUndefined();
  expect(parent.signal.aborted).toBe(true);
  expect(childSignal?.aborted).toBe(true);
});

test("parent cancellation rejects sidebar answers before native cancellation settles", async () => {
  let accept!: (value: typeof answer) => boolean;
  const native = Promise.withResolvers<typeof answer | undefined>();
  const parent = new AbortController();
  const dialog = observeAskDialog(() => native.promise, {
    open(_id, _questions, submit) { accept = submit as typeof accept; },
    close() {},
  });
  const result = dialog(questions, { signal: parent.signal });
  parent.abort();
  expect(accept(answer)).toBe(false);
  native.resolve(undefined);
  expect(await result).toBeUndefined();
});

test("rejects stale, wrong-session, wrong-prompt, and invalid question envelopes", () => {
  expect(validateReply(validReply, snapshot)).toBe(true);
  const variants = [
    { ...validReply, instance_id: "other" },
    { ...validReply, provider_session_id: "other" },
    { ...validReply, writer_pid: 456 },
    { ...validReply, revision: 6 },
    { ...validReply, prompt_id: "other" },
    { ...validReply, response: { kind: "question", answers: [{ id: "other", selected_options: ["two"] }] } },
    { ...validReply, response: { kind: "question", answers: [{ id: "q1", selected_options: ["not offered"] }] } },
    { ...validReply, response: { kind: "question", answers: [{ id: "q1", selected_options: [] }] } },
    { ...validReply, response: { kind: "question", answers: [{ id: "q1", selected_options: ["two", "two"] }] } },
    { ...validReply, response: { kind: "question", answers: [{ id: "q1", selected_options: ["two"], custom_input: "other" }] } },
    { ...validReply, response: { kind: "question", answers: [{ id: "q1", selected_options: [], custom_input: " " }] } },
  ];
  for (const value of variants) expect(validateReply(value, snapshot)).toBe(false);
  expect(validateReply({
    ...validReply,
    response: { kind: "question", answers: [
      { id: "q1", selected_options: ["two"] },
      { id: "q1", selected_options: ["two"] },
    ] },
  }, snapshot)).toBe(false);
});
test("allow_always replies require native prompt support", () => {
  const approvalSnapshot = {
    ...snapshot,
    prompt: { kind: "approval" as const, id: "approval-a", title: "Approve", allow_always: false },
  };
  const allowAlwaysReply = {
    ...validReply,
    prompt_id: "approval-a",
    response: { kind: "approval", choice: "allow_always" },
  };
  expect(validateReply(allowAlwaysReply, approvalSnapshot)).toBe(false);
  expect(validateReply(allowAlwaysReply, {
    ...approvalSnapshot,
    prompt: { ...approvalSnapshot.prompt, allow_always: true },
  })).toBe(true);
});

test("approval observer preserves the exact native result and key mapping is native", async () => {
  const nativeResult = false;
  const events: string[] = [];
  const result = await observeApproval(async () => nativeResult, () => events.push("open"), () => events.push("close"));
  expect(result).toBe(nativeResult);
  expect(events).toEqual(["open", "close"]);
  expect(nativeApprovalKey("allow", ["ctrl+enter", "ctrl+q"])).toBe("C-Enter");
  expect(nativeApprovalKey("allow", ["ctrl+q"])).toBe("C-q");
  expect(nativeApprovalKey("deny", ["ctrl+c", "escape"])).toBe("Escape");
  expect(nativeApprovalKey("allow_always", [])).toBeUndefined();
});
test("keymap reads the OMP 18 getKeys or the OMP 19 keysFor query", () => {
  const approve = "app.approval.approve";
  const cancel = "tui.select.cancel";
  expect(keymapKeys({ getKeys: action => (action === approve ? ["ctrl+enter"] : []) }, approve)).toEqual(["ctrl+enter"]);
  expect(keymapKeys({ keysFor: action => (action === cancel ? ["escape"] : []) }, cancel)).toEqual(["escape"]);
  expect(keymapKeys({}, approve)).toEqual([]);
  expect(keymapKeys({ keysFor: () => ["ctrl+q"], getKeys: () => ["ctrl+enter"] }, approve)).toEqual(["ctrl+q"]);
  expect(keymapKeys({}, approve, ["ctrl+enter", "ctrl+q"])).toEqual(["ctrl+enter", "ctrl+q"]);
  // An unbound cancel action yields no key, so a deny reply is left unanswered rather than guessed.
  expect(keymapKeys({ keysFor: () => [] }, cancel)).toEqual([]);
  expect(nativeApprovalKey("deny", keymapKeys({ keysFor: () => [] }, cancel))).toBeUndefined();
});
test("provider creates owner-only directories and uses the shared /tmp hook path", async () => {
  const uid = process.getuid();
  const scratch = mkdtempSync(path.join(tmpdir(), "aoe-omp-integration-"));
  const root = path.join(scratch, `aoe-hooks-${uid}`);
  const dir = path.join(root, "instance-a");
  try {
    expect(await ensurePrivateDirectories(root, dir, uid)).toBe(true);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(integrationDirectory(uid, "instance-a")).toBe(`/tmp/aoe-hooks-${uid}/instance-a`);
    chmodSync(root, 0o1700);
    expect(await ensurePrivateDirectories(root, dir, uid)).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("sandboxed directories accept the runtime parent and the host-owned mount", async () => {
  const uid = process.getuid();
  const scratch = mkdtempSync(path.join(tmpdir(), "aoe-omp-sandbox-"));
  const root = path.join(scratch, "aoe-hooks");
  const dir = path.join(root, "instance-a");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o755);
    expect(await ensurePrivateDirectories(root, dir, uid, true)).toBe(true);
    chmodSync(dir, 0o755);
    expect(await ensurePrivateDirectories(root, dir, uid, true)).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("the launch's mounted directory wins over the uid-derived hook path", () => {
  const uid = process.getuid();
  expect(usesMountedIntegrationDirectory({})).toBe(false);
  expect(usesMountedIntegrationDirectory({ AOE_INTEGRATION_DIR: "relative/instance-a" })).toBe(false);
  expect(usesMountedIntegrationDirectory({ AOE_INTEGRATION_DIR: "/tmp/aoe-hooks/instance-a" })).toBe(true);
  expect(integrationPaths({}, uid, "instance-a")).toEqual({
    root: `/tmp/aoe-hooks-${uid}`,
    dir: `/tmp/aoe-hooks-${uid}/instance-a`,
  });
  expect(integrationPaths({ AOE_INTEGRATION_DIR: "/tmp/aoe-hooks/instance-a" }, uid, "instance-a")).toEqual({
    root: "/tmp/aoe-hooks",
    dir: "/tmp/aoe-hooks/instance-a",
  });
  expect(integrationPaths({ AOE_INTEGRATION_DIR: "relative/instance-a" }, uid, "instance-a")).toEqual({
    root: `/tmp/aoe-hooks-${uid}`,
    dir: `/tmp/aoe-hooks-${uid}/instance-a`,
  });
});

test("only a canonical launch id scopes the session id sidecar", () => {
  const launchId = "7d442dd2-7b10-4cc4-9207-123456789abc";
  expect(sessionIdLeaf(launchId)).toBe(`session_id.${launchId}`);
  expect(sessionIdLeaf(undefined)).toBe("session_id");
  expect(sessionIdLeaf("")).toBe("session_id");
  expect(sessionIdLeaf("not-a-launch-id")).toBe("session_id");
  expect(sessionIdLeaf("7D442DD2-7B10-4CC4-9207-123456789ABC")).toBe("session_id");
});

test("extension registers no hooks outside an AoE instance", () => {
  const previousInstanceId = process.env.AOE_INSTANCE_ID;
  const previousPane = process.env.TMUX_PANE;
  delete process.env.AOE_INSTANCE_ID;
  delete process.env.TMUX_PANE;
  const registered: string[] = [];
  const pi = { on(event: string) { registered.push(event); } } as unknown as Parameters<typeof ompExtension>[0];
  try {
    ompExtension(pi);
    expect(registered).toEqual([]);
  } finally {
    if (previousInstanceId === undefined) delete process.env.AOE_INSTANCE_ID;
    else process.env.AOE_INSTANCE_ID = previousInstanceId;
    if (previousPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = previousPane;
  }
});

test("does not publish when the loaded OMP version is unavailable despite a supported PATH version", () => {
  const instanceId = `version-missing-${process.pid}-${randomUUID()}`;
  const scratch = mkdtempSync(path.join(tmpdir(), "omp-version-missing-"));
  const reportPath = path.join(integrationDirectory(process.getuid(), instanceId), "integration-agent-of-empires.omp.json");
  const extensionPath = path.resolve(import.meta.dir, "../omp-extension/index.ts");
  const script = `
import { mock } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
mock.module("@oh-my-pi/pi-coding-agent", () => ({}));
const { default: ompExtension, integrationDirectory } = await import(${JSON.stringify(extensionPath)});
const instanceId = process.env.AOE_INSTANCE_ID;
const handlers = new Map();
const pi = { on(event, handler) { if (typeof handler === "function") handlers.set(event, handler); } };
ompExtension(pi);
await handlers.get("session_start")?.({}, {
  agent: { kind: "main" },
  isIdle: () => true,
  sessionManager: { getSessionId: () => "provider-session" },
  ui: { onTerminalInput: () => () => {} },
});
handlers.get("agent_start")?.();
await new Promise(resolve => setTimeout(resolve, 10));
const reportPath = path.join(integrationDirectory(process.getuid(), instanceId), "integration-agent-of-empires.omp.json");
const published = existsSync(reportPath);
await Promise.resolve(handlers.get("session_shutdown")?.());
if (published) process.exit(1);
`;
  try {
    writeFileSync(path.join(scratch, "omp"), "#!/bin/sh\nprintf 'omp/18.11.3\\n'\n", { mode: 0o700 });
    execFileSync(process.execPath, ["-e", script], {
      encoding: "utf8",
      env: { ...process.env, PATH: scratch, AOE_INSTANCE_ID: instanceId },
    });
    expect(existsSync(reportPath)).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(path.dirname(reportPath), { recursive: true, force: true });
  }
});
