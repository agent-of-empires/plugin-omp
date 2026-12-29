import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI, ExtensionAskDialogQuestion, ExtensionAskDialogResult, ExtensionUIDialogOptions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";

type Question = { id: string; question: string; options: { label: string; description?: string }[]; multi?: boolean; recommended?: number };
type Prompt =
  | { kind: "approval"; id: string; title: string; allow_always: boolean }
  | { kind: "question"; id: string; title: string; questions: Question[] };
type Snapshot = {
  schema_version: 1; instance_id: string; provider_version: string; provider_session_id: string; writer_pid: number;
  // The launch that wrote this report. A sandboxed provider's pid is a container
  // pid, so the host accepts the report only while this names the active launch.
  launch_id?: string;
  revision: number; status: "running" | "waiting" | "idle" | "error"; reply_keys: string[]; prompt: Prompt | null;
};
type Reply = {
  schema_version: 1; instance_id: string; provider_session_id: string; writer_pid: number;
  revision: number; prompt_id: string; response_id: string;
  response: { kind: "approval"; choice: "allow" | "deny" | "allow_always" } | { kind: "question"; answers: { id: string; selected_options: string[]; custom_input?: string }[] };
};
type AskState = { id: string; questions: ExtensionAskDialogQuestion[]; accept: (result: ExtensionAskDialogResult) => boolean };
type ApprovalState = { id: string; title: string; replyable: boolean };
type TerminalInputUI = { onTerminalInput(handler: (data: string) => { consume?: boolean } | undefined): () => void };
type RemoteApproval = { id: string; title: string; answerable: boolean };
type ApprovalBroker = (approvalId: string, answer: "once" | "deny") => boolean;
/** OMP 19.4.3+ reports approvals through the runner's broker instead of calling an extension-wrappable `ui.approve`. */
type BrokerEvent = { approvalId?: string; answerable?: boolean; prompt?: { compact?: string } };

const SNAPSHOT_NAME = "integration-agent-of-empires.omp.json";
const REPLY_NAME = "integration-agent-of-empires.omp.reply.json";
// The launch names the directory it mounted for this session, which a sandbox
// needs: there the provider's uid is the container's, not the host's, so the
// path cannot be derived here.
const INTEGRATION_DIR_ENV = "AOE_INTEGRATION_DIR";
const SESSION_SOURCE_ENV = "AOE_SESSION_SOURCE";
const SESSION_ID_NAME = "session_id";
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEARTBEAT_MS = 5_000;
const MAX_REPLY_BYTES = 1_048_576;
const REPLY_KEY = "F12";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type TranscriptEntry =
  | { kind: "user"; text: string }
  | { kind: "agent"; text: string }
  | { kind: "tool"; id: string; name: string; args_preview?: string; content?: string; failed?: boolean };
export type TranscriptTurn = { turn_id: string; entries: TranscriptEntry[] };
export const TRANSCRIPT_TURN_PREFIX = "transcript-turn.";
const TRANSCRIPT_TEXT_LIMIT = 65_536;
const TRANSCRIPT_ARGS_LIMIT = 16_384;
const TRANSCRIPT_CONTENT_LIMIT = 65_536;
const TRANSCRIPT_ENTRY_LIMIT = 127;
const TRANSCRIPT_TOTAL_LIMIT = 1_048_576;

/** Cut text to a UTF-8 byte limit without splitting a code point. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) return text;
  if (maxBytes <= 0) return "";
  const buffer = Buffer.from(text, "utf8");
  let end = maxBytes;
  // A continuation byte at the cut means the code point that owns it does not fit.
  if ((buffer[end]! & 0xc0) === 0x80) {
    while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  }
  return buffer.subarray(0, end).toString("utf8");
}

/** Plain text of an OMP message: a string or its text content blocks. */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } =>
      isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map(block => block.text)
    .join("\n");
}

/** Plain text of a tool result, which may be a message or any value. */
export function toolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (isRecord(result)) {
    const text = messageText(result.content);
    if (text) return text;
    if (typeof result.text === "string") return result.text;
  }
  if (result === undefined) return "";
  try { return JSON.stringify(result) ?? ""; } catch { return ""; }
}

/** Collects the entries of one finished OMP turn for `sessions.transcript.append`. */
export class TranscriptCollector {
  private entries: TranscriptEntry[] = [];
  private toolArgs = new Map<string, unknown>();

  reset(): void {
    this.entries = [];
    this.toolArgs.clear();
  }

  private entryBytes(entry: TranscriptEntry): number {
    return entry.kind === "tool"
      ? Buffer.byteLength(entry.args_preview ?? "", "utf8") + Buffer.byteLength(entry.content ?? "", "utf8")
      : Buffer.byteLength(entry.text, "utf8");
  }

  private totalBytes(): number {
    return this.entries.reduce((sum, entry) => sum + this.entryBytes(entry), 0);
  }

  /**
   * Evicts the oldest entries so `entry` fits. Never evicts the opening user
   * entry. Evicts tool entries before agent entries, and agent entries only
   * when `evictAgents` is set.
   */
  private makeRoom(entry: TranscriptEntry, evictAgents: boolean): boolean {
    const bytes = this.entryBytes(entry);
    while (this.entries.length >= TRANSCRIPT_ENTRY_LIMIT || this.totalBytes() + bytes > TRANSCRIPT_TOTAL_LIMIT) {
      let drop = -1;
      for (let index = 0; index < this.entries.length; index++) {
        if (this.entries[index]!.kind === "tool") { drop = index; break; }
      }
      if (drop < 0 && evictAgents) {
        for (let index = 0; index < this.entries.length; index++) {
          if (this.entries[index]!.kind === "agent") { drop = index; break; }
        }
      }
      if (drop < 0) return false;
      this.entries.splice(drop, 1);
    }
    return true;
  }

  private add(entry: TranscriptEntry): void {
    if (entry.kind === "user") {
      // Only the opening entry is a user entry, so it is always kept.
      const text = truncateUtf8(entry.text, TRANSCRIPT_TEXT_LIMIT);
      if (!text.trim()) return;
      if (!this.makeRoom({ kind: "user", text }, false)) return;
      this.entries.push({ kind: "user", text });
      return;
    }
    if (entry.kind === "agent") {
      // The final assistant answer arrives last; make room for it by dropping
      // the oldest tool entries and, if still needed, the oldest agent entries.
      const text = truncateUtf8(entry.text, TRANSCRIPT_TEXT_LIMIT);
      if (!text.trim()) return;
      const next: TranscriptEntry = { kind: "agent", text };
      if (!this.makeRoom(next, true)) return;
      this.entries.push(next);
      return;
    }
    const args = truncateUtf8(entry.args_preview ?? "", TRANSCRIPT_ARGS_LIMIT);
    const content = truncateUtf8(entry.content ?? "", TRANSCRIPT_CONTENT_LIMIT);
    const next: TranscriptEntry = { kind: "tool", id: entry.id, name: entry.name, ...(args ? { args_preview: args } : {}), ...(content ? { content } : {}), ...(entry.failed ? { failed: true } : {}) };
    if (!this.makeRoom(next, false)) return;
    this.entries.push(next);
  }

  onMessageEnd(message: unknown): void {
    if (!isRecord(message)) return;
    if (message.role === "user") {
      // A user entry must open the turn; only the prompt that started it counts.
      if (this.entries.length > 0) return;
      const text = messageText(message.content);
      if (text.trim()) this.add({ kind: "user", text });
      return;
    }
    if (message.role !== "assistant") return;
    const text = messageText(message.content);
    if (text.trim()) this.add({ kind: "agent", text });
  }

  onToolStart(event: unknown): void {
    if (!isRecord(event) || typeof event.toolCallId !== "string") return;
    this.toolArgs.set(event.toolCallId, event.args);
  }

  onToolEnd(event: unknown): void {
    if (!isRecord(event) || typeof event.toolCallId !== "string" || typeof event.toolName !== "string") return;
    const id = truncateUtf8(event.toolCallId, 256);
    const name = truncateUtf8(event.toolName, 256);
    const args = this.toolArgs.get(event.toolCallId);
    this.toolArgs.delete(event.toolCallId);
    if (!id || !name) return;
    let argsPreview = "";
    if (args !== undefined) {
      try { argsPreview = JSON.stringify(args) ?? ""; } catch { argsPreview = ""; }
    }
    const entry: TranscriptEntry = { kind: "tool", id, name, args_preview: argsPreview, content: toolResultText(event.result), failed: event.isError === true };
    this.add(entry);
  }

  finishTurn(): TranscriptTurn | null {
    if (this.entries.length === 0) { this.reset(); return null; }
    const turn = { turn_id: randomUUID(), entries: this.entries };
    this.reset();
    return turn;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function validateReply(value: unknown, snapshot: Snapshot): value is Reply {
  if (!isRecord(value) || value.schema_version !== 1 || value.instance_id !== snapshot.instance_id ||
      value.provider_session_id !== snapshot.provider_session_id || value.writer_pid !== snapshot.writer_pid ||
      value.revision !== snapshot.revision || value.prompt_id !== snapshot.prompt?.id ||
      typeof value.response_id !== "string" || !UUID.test(value.response_id) || !isRecord(value.response)) return false;
  const response = value.response;
  if (snapshot.prompt?.kind === "approval") {
    if (response.kind !== "approval" || (response.choice !== "allow" && response.choice !== "allow_always" && response.choice !== "deny")) return false;
    return response.choice !== "allow_always" || snapshot.prompt.allow_always;
  }
  if (snapshot.prompt?.kind !== "question" || response.kind !== "question" || !Array.isArray(response.answers) ||
      response.answers.length !== snapshot.prompt.questions.length) return false;
  return snapshot.prompt.questions.every((question, index) => {
    const answer = response.answers[index];
    if (!isRecord(answer) || answer.id !== question.id || !Array.isArray(answer.selected_options) ||
        !answer.selected_options.every(option => typeof option === "string" && question.options.some(item => item.label === option)) ||
        new Set(answer.selected_options).size !== answer.selected_options.length) return false;
    if (answer.custom_input !== undefined && (typeof answer.custom_input !== "string" || !answer.custom_input.trim())) return false;
    if (question.multi) return true;
    const hasOption = answer.selected_options.length === 1;
    const hasCustom = typeof answer.custom_input === "string" && answer.custom_input.trim().length > 0;
    return hasOption !== hasCustom;
  });
}

function resolveInstanceId(): string | undefined {
  const direct = process.env.AOE_INSTANCE_ID?.trim();
  if (direct && /^[A-Za-z0-9_-]{1,128}$/.test(direct)) return direct;
  const pane = process.env.TMUX_PANE;
  if (!pane || !/^%[0-9]+$/.test(pane)) return undefined;
  try {
    const result = execFileSync("tmux", ["show-environment", "-h", "-t", pane, "AOE_INSTANCE_ID"], { encoding: "utf8", timeout: 1000 }).trim();
    const value = result.startsWith("AOE_INSTANCE_ID=") ? result.slice("AOE_INSTANCE_ID=".length) : "";
    return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
  } catch { return undefined; }
}

function questionPrompt(id: string, questions: ExtensionAskDialogQuestion[]): Prompt {
  return { kind: "question", id, title: questions.map(q => q.question).join("\n"), questions: questions.map(q => ({
    id: q.id, question: q.question,
    options: q.options.map(({ label, description }) => description === undefined ? { label } : { label, description }),
    ...(q.multi === undefined ? {} : { multi: q.multi }), ...(q.recommended === undefined ? {} : { recommended: q.recommended }),
  })) };
}

function safeDirectorySync(dir: string, uid: number, sandboxed = false, parent = false): boolean {
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    // A sandboxed provider sees the host-owned mount as another uid. The parent
    // is created by the container runtime and is not the private host directory.
    if (sandboxed && parent) return true;
    return (stat.mode & 0o7777) === 0o700 && (sandboxed || stat.uid === uid);
  } catch { return false; }
}

function readReply(file: string, uid: number, current: Snapshot, sandboxed = false): Reply | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(descriptor);
    // The host writes the reply as its own uid; a rootful sandbox reads it as root.
    if (!stat.isFile() || (!sandboxed && stat.uid !== uid) || (stat.mode & 0o7777) !== 0o600 || stat.size > MAX_REPLY_BYTES) return undefined;
    const value: unknown = JSON.parse(readFileSync(descriptor, "utf8"));
    return validateReply(value, current) ? value : undefined;
  } catch { return undefined; }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
}
async function writePrivateFile(dir: string, name: string, contents: string, mode: number): Promise<void> {
  const temporary = path.join(dir, `.${name}.${process.pid}.${randomUUID()}.tmp`);
  try {
    const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, mode);
    try { await file.chmod(mode); await file.writeFile(contents, "utf8"); await file.sync(); } finally { await file.close(); }
    await rename(temporary, path.join(dir, name));
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function ownsSnapshot(file: string, uid: number, instanceId: string, sessionId: string, sandboxed = false): Promise<boolean> {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(descriptor);
    const mode = stat.mode & 0o7777;
    const modeOk = mode === 0o600 || (sandboxed && mode === 0o644);
    if (!stat.isFile() || stat.uid !== uid || !modeOk || stat.size > MAX_REPLY_BYTES) return false;
    const value: unknown = JSON.parse(readFileSync(descriptor, "utf8"));
    return isRecord(value) && value.instance_id === instanceId && value.provider_session_id === sessionId && value.writer_pid === process.pid;
  } catch { return false; }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
}
export async function ensurePrivateDirectories(root: string, dir: string, uid: number, sandboxed = false): Promise<boolean> {
  for (const [index, directory] of [root, dir].entries()) {
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) { if (!isRecord(error) || error.code !== "EEXIST") return false; }
    if (!safeDirectorySync(directory, uid, sandboxed, index === 0)) return false;
  }
  return true;
}

export function integrationDirectory(uid: number, instanceId: string): string {
  return path.join("/tmp", `aoe-hooks-${uid}`, instanceId);
}

export function usesMountedIntegrationDirectory(env: NodeJS.ProcessEnv): boolean {
  const configured = env[INTEGRATION_DIR_ENV]?.trim();
  return Boolean(configured && path.isAbsolute(configured));
}

export function integrationPaths(env: NodeJS.ProcessEnv, uid: number, instanceId: string): { root: string; dir: string } {
  const dir = usesMountedIntegrationDirectory(env) ? env[INTEGRATION_DIR_ENV]!.trim() : integrationDirectory(uid, instanceId);
  return { root: path.dirname(dir), dir };
}

/// Only a canonical launch id scopes anything: it names the sidecar leaf, and it
/// is the launch the host matches a sandboxed report against.
export function canonicalLaunchId(source: string | undefined): string | undefined {
  const trimmed = source?.trim();
  return trimmed && CANONICAL_UUID.test(trimmed) ? trimmed : undefined;
}

/// Mirrors the host's leaf rule, so an earlier launch's id is never read as this
/// launch's identity.
export function sessionIdLeaf(source: string | undefined): string {
  const launch = canonicalLaunchId(source);
  return launch ? `${SESSION_ID_NAME}.${launch}` : SESSION_ID_NAME;
}
type AskDialog = (questions: ExtensionAskDialogQuestion[], options?: ExtensionUIDialogOptions) => Promise<ExtensionAskDialogResult | undefined>;
type AskObserver = {
  open: (id: string, questions: ExtensionAskDialogQuestion[], accept: (result: ExtensionAskDialogResult) => boolean) => void;
  close: (id: string) => void;
};

export function observeAskDialog(nativeAsk: AskDialog, observer: AskObserver): AskDialog {
  return async (questions, options) => {
    const id = randomUUID();
    const controller = new AbortController();
    const childSignal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const { promise: external, resolve: resolveExternal } = Promise.withResolvers<ExtensionAskDialogResult>();
    const { promise: nativeSettled, resolve: settleNative } = Promise.withResolvers<void>();
    let pending = true;
    let externalAnswer = false;
    const accept = (result: ExtensionAskDialogResult): boolean => {
      if (!pending || externalAnswer || options?.signal?.aborted) return false;
      externalAnswer = true;
      pending = false;
      controller.abort();
      void nativeSettled.then(() => resolveExternal(result));
      return true;
    };
    try { observer.open(id, questions, accept); } catch { /* Observation must not disrupt the native dialog. */ }
    let native: Promise<ExtensionAskDialogResult | undefined>;
    try { native = Promise.resolve(nativeAsk(questions, { ...options, signal: childSignal })); }
    catch (error) {
      pending = false;
      try { observer.close(id); } catch { /* Preserve the native exception. */ }
      throw error;
    }
    native.then(() => settleNative(), () => settleNative());
    try {
      return await Promise.race([native.then(result => {
        if (externalAnswer) return external;
        pending = false;
        return result;
      }, error => {
        if (externalAnswer) return external;
        pending = false;
        throw error;
      }), external]);
    } finally {
      pending = false;
      try { observer.close(id); } catch { /* Observation must not replace the native result. */ }
    }
  };
}
export async function observeApproval<T>(nativeApproval: () => Promise<T>, onOpen: () => void, onClose: () => void): Promise<T> {
  try { onOpen(); } catch { /* Observation must not change the native decision. */ }
  try {
    return await nativeApproval();
  } finally {
    try { onClose(); } catch { /* Observation must not change the native decision. */ }
  }
}

/** The keymap query changed names across OMP 18/19; read whichever the runtime exposes. */
type KeymapQuery = {
  getKeys?: (action: string) => readonly string[];
  keysFor?: (action: string) => readonly string[];
};
export function keymapKeys(keymap: KeymapQuery, action: string, fallback: readonly string[] = []): string[] {
  const keys = keymap.keysFor?.(action) ?? keymap.getKeys?.(action) ?? [];
  return keys.length > 0 ? [...keys] : [...fallback];
}
export function nativeApprovalKey(choice: "allow" | "deny" | "allow_always", bindings: readonly string[]): string | undefined {
  if (choice === "allow_always") return undefined;
  const orderedBindings = choice === "deny"
    ? [...bindings.filter(binding => binding.toLowerCase().endsWith("escape")),
      ...bindings.filter(binding => !binding.toLowerCase().endsWith("escape"))]
    : bindings;
  for (const binding of orderedBindings) {
    const parts = binding.toLowerCase().split("+");
    const key = parts.pop();
    if (!key) continue;
    const modifiers: string[] = [];
    let supported = true;
    for (const modifier of parts) {
      if (modifier === "ctrl") modifiers.push("C");
      else if (modifier === "alt") modifiers.push("M");
      else if (modifier === "shift") modifiers.push("S");
      else supported = false;
    }
    if (!supported || !/^(?:[a-z0-9]|enter|return|escape|esc|tab|space|up|down|left|right|f(?:[1-9]|1[0-2]))$/.test(key)) continue;
    const names: Record<string, string> = { return: "Enter", esc: "Escape", space: "Space" };
    const name = names[key] ?? (/^[a-z0-9]$/.test(key) ? key : key[0]!.toUpperCase() + key.slice(1));
    return [...modifiers, name].join("-");
  }
  return undefined;
}


export default function (pi: ExtensionAPI): void {
  const instanceId = resolveInstanceId();
  if (!instanceId || typeof process.getuid !== "function") return;
  const uid = process.getuid();
  const sandboxed = usesMountedIntegrationDirectory(process.env);
  // A rootful sandbox writes as container root; the host may be non-root, so the
  // report and session id must be 0644 there. The host-owned directory stays 0700.
  const fileMode = sandboxed ? 0o644 : 0o600;
  const { root, dir } = integrationPaths(process.env, uid, instanceId);
  const snapshotPath = path.join(dir, SNAPSHOT_NAME);
  const replyPath = path.join(dir, REPLY_NAME);
  const launchId = canonicalLaunchId(process.env[SESSION_SOURCE_ENV]);
  const sessionIdPath = path.join(dir, sessionIdLeaf(process.env[SESSION_SOURCE_ENV]));
  let sessionId = "";
  let revision = 0;
  let prompt: Prompt | null = null;
  let activity: "running" | "idle" = "idle";
  let status: Snapshot["status"] = activity;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unlisten: (() => void) | undefined;
  let currentAsk: AskState | undefined;
  let activeApproval: ApprovalState | undefined;
  let remoteApprovals: RemoteApproval[] = [];
  let resolveApproval: ApprovalBroker | undefined;
  // The built-in ask tool renders through formDialog from OMP 18.18.3 and on
  // 19.x, which the per-extension UI wrapper cannot observe. Its tool call
  // lifecycle is visible on every supported runtime, so track in-flight calls.
  const pendingAsks = new Set<string>();
  let approvalQueue: { id: string; title: string }[] = [];
  let approvalBindings: string[] = [];
  let cancelBindings: string[] = [];
  let handledPromptId: string | undefined;
  let transcript: TranscriptCollector | undefined;
  let collecting = false;

  let providerVersion = "";
  const currentSnapshot = (): Snapshot => ({ schema_version: 1, instance_id: instanceId, provider_version: providerVersion, provider_session_id: sessionId,
    writer_pid: process.pid, launch_id: launchId, revision, status, reply_keys: [REPLY_KEY], prompt });
  let writeQueue = Promise.resolve();
  // `session_id` is this launch's conversation identity, so the host can resume
  // it without parsing OMP's own store. Rewritten with the heartbeat to stay
  // fresh for every reader that bounds the sidecar's age.
  const writeFiles = async (): Promise<void> => {
    if (!(await ensurePrivateDirectories(root, dir, uid, sandboxed))) return;
    await writePrivateFile(dir, SNAPSHOT_NAME, JSON.stringify(currentSnapshot()), fileMode);
    if (sessionId) await writePrivateFile(dir, path.basename(sessionIdPath), sessionId, fileMode);
    try { const directory = await open(dir, constants.O_RDONLY); await directory.sync(); await directory.close(); } catch { /* best effort */ }
  };

  // One file per finished turn, beside the status report. The plugin worker reads
  // it in the host's copy of this directory and calls `sessions.transcript.append`.
  // A failed write keeps the turn at the head of the queue for the next attempt,
  // so a later turn can never overtake it.
  let lastTurnStamp = 0;
  let turnStampSeeded = false;
  // Seed from the newest turn file already in the directory so a clock that
  // moved backward across a restart never gives a new turn an earlier stamp.
  const seedTurnStamp = async (): Promise<boolean> => {
    if (turnStampSeeded) return true;
    try {
      for (const name of await readdir(dir)) {
        if (!name.startsWith(TRANSCRIPT_TURN_PREFIX)) continue;
        const match = /^transcript-turn\.(\d+)-/.exec(name);
        if (!match) continue;
        const stamp = Number(match[1]);
        if (Number.isSafeInteger(stamp) && stamp > lastTurnStamp) lastTurnStamp = stamp;
      }
      turnStampSeeded = true;
      return true;
    } catch { return false; /* No write without a seed: the next drain scans again. */ }
  };
  const pendingTurns: TranscriptTurn[] = [];
  const drainTranscriptTurns = async (): Promise<void> => {
    while (pendingTurns.length > 0) {
      if (!(await ensurePrivateDirectories(root, dir, uid, sandboxed))) return;
      if (!(await seedTurnStamp())) return;
      const turn = pendingTurns[0]!;
      try {
        // A stamp past the safe-integer limit cannot increase, and two turns with one
        // stamp sort by their ids instead of their order. Keep the turn pending.
        if (lastTurnStamp >= Number.MAX_SAFE_INTEGER) return;
        lastTurnStamp = Math.max(Date.now(), lastTurnStamp + 1);
        // A safe integer stamp is at most 16 digits, so the fixed width keeps
        // the file names in the same order as their numeric stamps.
        await writePrivateFile(dir, `${TRANSCRIPT_TURN_PREFIX}${lastTurnStamp.toString().padStart(16, "0")}-${turn.turn_id}.json`, JSON.stringify(turn), fileMode);
        pendingTurns.shift();
      } catch { return; }
    }
  };
  const writeSnapshot = (): Promise<void> => {
    if (!providerVersion) return writeQueue;
    writeQueue = writeQueue.then(async () => {
      try { await writeFiles(); } catch { /* the next write retries */ }
      await drainTranscriptTurns();
    }).catch(() => undefined);
    return writeQueue;
  };
  const flushTranscript = (): void => {
    if (!collecting || !transcript || !providerVersion) return;
    const turn = transcript.finishTurn();
    if (!turn) return;
    pendingTurns.push(turn);
    writeQueue = writeQueue.then(drainTranscriptTurns).catch(() => undefined);
  };
  const publish = (nextPrompt: Prompt | null, nextStatus: Snapshot["status"]): void => {
    if (prompt?.id !== nextPrompt?.id) handledPromptId = undefined;
    if (JSON.stringify(prompt) !== JSON.stringify(nextPrompt) || status !== nextStatus) revision++;
    prompt = nextPrompt; status = nextStatus;
    void writeSnapshot();
  };
  const publishActivity = (): void => {
    // Like the OMP 18 UI wrap, an unanswerable approval still keeps the session waiting without a reply prompt.
    // Skip host-only approvals when an answerable one is also pending; only one prompt fits the schema.
    const remote = remoteApprovals.find(item => item.answerable) ?? remoteApprovals[0];
    const asking = pendingAsks.size > 0;
    const nextPrompt = currentAsk ? questionPrompt(currentAsk.id, currentAsk.questions)
      : activeApproval?.replyable ? { kind: "approval" as const, id: activeApproval.id, title: activeApproval.title, allow_always: false }
      : remote?.answerable ? { kind: "approval" as const, id: remote.id, title: remote.title, allow_always: false }
      : null;
    publish(nextPrompt, currentAsk || asking || activeApproval || remote ? "waiting" : activity);
  };

  const handleReply = (reply: Reply): boolean => {
    if (handledPromptId === reply.prompt_id) return false;
    if (reply.response.kind === "question" && currentAsk?.id === reply.prompt_id) {
      const ask = currentAsk;
      const result: ExtensionAskDialogResult = { kind: "submit", results: reply.response.answers.map(answer => {
        const question = ask.questions.find(item => item.id === answer.id)!;
        return { id: question.id, question: question.question, options: question.options.map(option => option.label),
          multi: question.multi ?? false, selectedOptions: answer.selected_options, customInput: answer.custom_input, timedOut: false };
      }) };
      if (!ask.accept(result)) return false;
      handledPromptId = reply.prompt_id;
      unlink(replyPath).catch(() => undefined);
      return true;
    }
    const remote = reply.response.kind === "approval"
      ? remoteApprovals.find(item => item.id === reply.prompt_id && item.answerable) : undefined;
    if (remote && resolveApproval) {
      // The approve-this-call-only answer keeps the AoE bridge's existing semantics; AoE never asks for session grants.
      if (!resolveApproval(remote.id, reply.response.choice === "deny" ? "deny" : "once")) return false;
      handledPromptId = reply.prompt_id;
      unlink(replyPath).catch(() => undefined);
      return true;
    }
    if (reply.response.kind !== "approval" || !activeApproval?.replyable || activeApproval.id !== reply.prompt_id) return false;
    const bindings = reply.response.choice === "allow" ? approvalBindings : cancelBindings;
    const key = nativeApprovalKey(reply.response.choice, bindings);
    const pane = process.env.TMUX_PANE;
    if (!key || !pane || !/^%[0-9]+$/.test(pane)) return false;
    try { execFileSync("tmux", ["send-keys", "-t", pane, key], { timeout: 1000, stdio: "ignore" }); }
    catch { return false; }
    handledPromptId = reply.prompt_id;
    unlink(replyPath).catch(() => undefined);
    return true;
  };

  const listenForReplies = (ui: TerminalInputUI): (() => void) => ui.onTerminalInput(data => {
    if (data !== "\u001b[24~" || !safeDirectorySync(root, uid, sandboxed, true) || !safeDirectorySync(dir, uid, sandboxed)) return;
    const reply = readReply(replyPath, uid, currentSnapshot(), sandboxed);
    if (!reply) return;
    if (handledPromptId === reply.prompt_id) {
      unlink(replyPath).catch(() => undefined);
      return { consume: true };
    }
    return handleReply(reply) ? { consume: true } : undefined;
  });

  pi.on("session_start", async (_event, ctx) => {
    // Spawned sessions inherit this launch's identity and can share its PID.
    if (ctx.agent.kind !== "main") return;
    sessionId = ctx.sessionManager.getSessionId();
    if (!sessionId) return;
    activity = ctx.isIdle() ? "idle" : "running";
    status = activity;
    try {
      const { VERSION } = await import("@oh-my-pi/pi-coding-agent");
      if (!VERSION) return;
      providerVersion = VERSION;
    } catch { return; }
    transcript = new TranscriptCollector();
    collecting = true;
    try {
      // omp injects its SDK through pi, and that keymap is what the native
      // approval prompt renders, so the reply uses omp's own keys. OMP 19.2
      // renamed the query from getKeys to keysFor.
      const keymap = pi.pi.KeybindingsManager.create() as unknown as KeymapQuery;
      // An unbound approve action still answers to OMP's fixed chords, so match those.
      // Cancel has no fixed chord, and guessing one can approve the call when Escape is
      // bound to approve; an unbound cancel is therefore left unanswered.
      approvalBindings = keymapKeys(keymap, "app.approval.approve", ["ctrl+enter", "ctrl+q"]);
      cancelBindings = keymapKeys(keymap, "tui.select.cancel");
    } catch { /* Native approval remains available when key observation fails. */ }
    const broker = ctx as typeof ctx & { resolveToolApproval?: (approvalId: string, answer: string) => unknown };
    if (typeof broker.resolveToolApproval === "function") {
      const resolve = broker.resolveToolApproval.bind(broker);
      resolveApproval = (approvalId, answer) => resolve(approvalId, answer) === true;
    }
    const ui = ctx.ui;
    // OMP 19.3+ gives each extension its own UI wrapper (`uiForOwner`) that the host never calls, so
    // an assignment to ui.approve/ui.askDialog never reaches the prompt. 19.3.0-19.4.2 still emit
    // approval events, but without the broker fields or a resolver, so this bridge cannot publish or
    // answer them; their approvals stay native. 19.4.3+ reports approvals through the broker above.
    // OMP 18 through 19.2 hand handlers the shared UI, so the wrap below stays effective there.
    // The built-in ask tool renders through formDialog on 19.x, so its questions are not observed;
    // ui.askDialog prompts follow the wrap and are published only where it is effective.
    if (!resolveApproval && ui.askDialog) {
      const nativeAsk = ui.askDialog.bind(ui);
      ui.askDialog = observeAskDialog(nativeAsk, {
        open(id, questions, accept) {
          currentAsk = { id, questions, accept };
          publishActivity();
        },
        close(id) {
          if (currentAsk?.id === id) currentAsk = undefined;
          publishActivity();
        },
      });
    }
    if (!resolveApproval && ui.approve) {
      const nativeApprove = ui.approve.bind(ui);
      ui.approve = (approval, options) => {
        const paired = approvalQueue.length === 1 ? approvalQueue.shift() : undefined;
        const approvalId = paired?.id ?? randomUUID();
        const title = paired?.title ?? approval.compact;
        activeApproval = { id: approvalId, title, replyable: !!paired };
        return observeApproval(
          () => nativeApprove(approval, options),
          () => publishActivity(),
          () => {
            if (activeApproval?.id === approvalId) activeApproval = undefined;
            publishActivity();
          },
        );
      };
    }
    unlisten = listenForReplies(ui);
    await writeSnapshot();
    heartbeat = setInterval(() => void writeSnapshot(), HEARTBEAT_MS);
  });

  pi.on("session_switch", (_event, ctx) => {
    if (!providerVersion) return;
    const next = ctx.sessionManager.getSessionId();
    if (next === sessionId) return;
    sessionId = next;
    // A session switch can abandon a run without an agent_end.
    activity = ctx.isIdle() ? "idle" : "running";
    currentAsk = undefined;
    activeApproval = undefined;
    remoteApprovals = [];
    pendingAsks.clear();
    approvalQueue = [];
    handledPromptId = undefined;
    transcript?.reset();
    try { unlisten?.(); } catch { /* The previous session's UI is already torn down. */ }
    unlisten = listenForReplies(ctx.ui);
    revision++;
    publishActivity();
  });
  // The built-in ask prompt stays answerable in OMP's terminal: the snapshot
  // reports waiting without a reply prompt, like an unanswerable approval. The
  // execution events fire only after preflight, so a blocked call cannot stick.
  // OMP emits start before AskTool waits for an earlier batched tool, so a
  // batched question can report waiting briefly before its dialog opens.
  pi.on("tool_execution_start", event => {
    if (collecting) transcript?.onToolStart(event);
    if (event.toolName !== "ask") return;
    pendingAsks.add(event.toolCallId);
    publishActivity();
  });
  pi.on("tool_execution_end", event => {
    if (collecting) transcript?.onToolEnd(event);
    if (event.toolName !== "ask") return;
    if (!pendingAsks.delete(event.toolCallId)) return;
    publishActivity();
  });
  pi.on("tool_approval_requested", event => {
    if (event.sessionId !== sessionId) return;
    if (!resolveApproval) {
      // OMP 18 has no resolver: the UI wrap above pairs these with its own calls by tool-call id.
      approvalQueue.push({ id: event.toolCallId, title: event.reason ?? event.toolName });
      return;
    }
    const brokerEvent = event as typeof event & BrokerEvent;
    if (!brokerEvent.approvalId) return;
    remoteApprovals.push({
      id: brokerEvent.approvalId,
      title: brokerEvent.prompt?.compact ?? event.reason ?? event.toolName,
      answerable: brokerEvent.answerable === true,
    });
    publishActivity();
  });
  pi.on("tool_approval_resolved", event => {
    if (event.sessionId !== sessionId) return;
    if (!resolveApproval) {
      approvalQueue = approvalQueue.filter(item => item.id !== event.toolCallId);
      return;
    }
    const brokerEvent = event as typeof event & BrokerEvent;
    if (!brokerEvent.approvalId) return;
    const before = remoteApprovals.length;
    remoteApprovals = remoteApprovals.filter(item => item.id !== brokerEvent.approvalId);
    if (remoteApprovals.length !== before) publishActivity();
  });
  pi.on("message_end", event => {
    if (collecting) transcript?.onMessageEnd(event.message);
  });
  pi.on("agent_start", () => { activity = "running"; publishActivity(); });
  pi.on("agent_end", event => {
    activity = event.willContinue ? "running" : "idle";
    publishActivity();
    if (!event.willContinue) flushTranscript();
  });
  pi.on("session_shutdown", async () => {
    if (!providerVersion) return;
    collecting = false;
    transcript?.reset();
    clearInterval(heartbeat);
    unlisten?.();
    await writeQueue;
    // A transient failure of the final turn write leaves it pending; retry it
    // once before exit, and report it when it still cannot be saved.
    await drainTranscriptTurns();
    if (pendingTurns.length > 0) {
      process.stderr.write(`omp extension: ${pendingTurns.length} transcript turn(s) remain unsaved\n`);
    }
    if (!safeDirectorySync(root, uid, sandboxed, true) || !safeDirectorySync(dir, uid, sandboxed)) return;
    // The session id stays: the host flushes it after this process exits, and the
    // launch-scoped leaf keeps it from ever being read as a later launch's.
    if (await ownsSnapshot(snapshotPath, uid, instanceId, sessionId, sandboxed)) await unlink(snapshotPath).catch(() => undefined);
  });
}
