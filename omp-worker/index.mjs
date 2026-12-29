// The OMP plugin worker: forwards finished turns the companion OMP extension
// records beside its status report to the host's `sessions.transcript.append`.
// One worker serves every OMP pane session of the profile.
import { realpathSync } from "node:fs";
import { lstat, readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

export const TURN_FILE = /^transcript-turn\.[A-Za-z0-9._-]+\.json$/;
const TURN_PREFIX = "transcript-turn.";
const DIRECTORY_NAME = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_DIRECTORIES_PER_POLL = 512;
const INVALID_PARAMS_CODE = -32602;
// Refusals that retrying cannot change: the turn is dropped instead of retried
// on every poll. `handoff_pending`, timeouts and internal errors keep the file.
export const PERMANENT_KINDS = new Set([
  "session_not_found",
  "worker_runtime",
  "plugin_not_declaring",
  "invalid_turn_id",
  "invalid_entries",
  "invalid_user_entry",
  "invalid_text",
  "invalid_tool",
  "invalid_size",
  "capability_missing",
]);

/** True when `dir` is a real directory, owned by `uid`, with mode 0700. */
export async function safeDirectory(dir, uid) {
  try {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (uid !== undefined && stat.uid !== uid) return false;
    return (stat.mode & 0o7777) === 0o700;
  } catch { return false; }
}

export function hooksRoot(env = process.env, uid = process.getuid?.()) {
  return env.AOE_WORKER_HOOKS_ROOT || `/tmp/aoe-hooks-${uid ?? 0}`;
}

/**
 * Order turn files by their numeric stamp, then by name. The stamp width is not
 * fixed across every writer, so a plain string sort can forward an older turn
 * after a newer one (`9999999999999` sorts after `10000000000000`).
 */
export function compareTurnFiles(left, right) {
  const leftStamp = /^transcript-turn\.(\d+)-/.exec(left);
  const rightStamp = /^transcript-turn\.(\d+)-/.exec(right);
  if (leftStamp && rightStamp) {
    const difference = Number(leftStamp[1]) - Number(rightStamp[1]);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

/** A finished turn as written by the companion extension, or undefined when unusable. */
export function parseTurn(text) {
  let value;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { turn_id, entries } = value;
  if (typeof turn_id !== "string" || Buffer.byteLength(turn_id) < 1 || Buffer.byteLength(turn_id) > 256) return undefined;
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 127) return undefined;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    if (entry.kind === "user" || entry.kind === "agent") {
      if (typeof entry.text !== "string" || !entry.text.trim()) return undefined;
    } else if (entry.kind === "tool") {
      if (typeof entry.id !== "string" || !entry.id || Buffer.byteLength(entry.id) > 256) return undefined;
      if (typeof entry.name !== "string" || !entry.name || Buffer.byteLength(entry.name) > 256) return undefined;
    } else return undefined;
  }
  return { turn_id, entries };
}

export class TranscriptForwarder {
  constructor({ call, root, log = () => {}, uid = process.getuid?.() }) {
    this.call = call;
    this.root = root;
    this.log = log;
    this.uid = uid;
    this.cursor = "";
  }

  async poll() {
    if (!(await safeDirectory(this.root, this.uid))) return;
    let dirs;
    try { dirs = await readdir(this.root, { withFileTypes: true }); } catch { return; }
    const names = dirs
      .filter(dir => dir.isDirectory() && DIRECTORY_NAME.test(dir.name))
      .map(dir => dir.name)
      .sort();
    if (names.length === 0) return;
    // Continue after the last directory of the previous poll, then wrap, so a
    // root with more than 512 sessions still serves every session.
    let start = 0;
    if (this.cursor) {
      const next = names.findIndex(name => name > this.cursor);
      start = next === -1 ? 0 : next;
    }
    let scanned = 0;
    let last = this.cursor;
    for (let offset = 0; offset < names.length && scanned < MAX_DIRECTORIES_PER_POLL; offset++) {
      const name = names[(start + offset) % names.length];
      scanned++;
      last = name;
      // The directory name is the AoE session id (AOE_INSTANCE_ID).
      const dirPath = path.join(this.root, name);
      if (!(await safeDirectory(dirPath, this.uid))) continue;
      let files;
      try { files = await readdir(dirPath, { withFileTypes: true }); } catch { continue; }
      const turns = files
        .filter(file => file.isFile() && file.name.startsWith(TURN_PREFIX) && TURN_FILE.test(file.name))
        .map(file => file.name)
        .sort(compareTurnFiles);
      for (const file of turns) {
        const filePath = path.join(dirPath, file);
        let text;
        try { text = await readFile(filePath, "utf8"); } catch (error) {
          if (error && typeof error === "object" && error.code === "ENOENT") continue;
          this.log(`retrying turn file ${name}/${file}: ${error instanceof Error ? error.message : String(error)}`);
          break;
        }
        const turn = parseTurn(text);
        if (!turn) {
          await unlink(filePath).catch(() => undefined);
          this.log(`dropping malformed turn ${name}/${file}`);
          continue;
        }
        try {
          await this.call("sessions.transcript.append", { session_id: name, turn_id: turn.turn_id, entries: turn.entries });
          await unlink(filePath).catch(() => undefined);
        } catch (error) {
          const kind = error && typeof error === "object" ? error.kind : undefined;
          const code = error && typeof error === "object" ? error.code : undefined;
          if (PERMANENT_KINDS.has(kind) || code === INVALID_PARAMS_CODE) {
            await unlink(filePath).catch(() => undefined);
            this.log(`dropping turn ${turn.turn_id} for ${name}: ${kind ?? code}`);
          } else {
            this.log(`retrying turn ${turn.turn_id} for ${name}: ${error instanceof Error ? error.message : String(error)}`);
            // Keep this session's later turns for the next poll so appends stay in order.
            break;
          }
        }
      }
    }
    this.cursor = last;
  }
}

/** JSON-RPC 2.0 over newline-delimited stdio, the host's worker transport. */
export function createTransport(input = process.stdin, output = process.stdout) {
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  const { promise: done, resolve: finish } = Promise.withResolvers();
  const write = message => { output.write(`${JSON.stringify(message)}\n`); };
  const call = (method, params, timeoutMs = 15_000) => {
    if (closed) return Promise.reject(Object.assign(new Error("host closed"), { kind: "closed" }));
    const id = `w-${++nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error(`${method} timed out`), { kind: "timeout" }));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      write({ jsonrpc: "2.0", id, method, params });
    });
  };
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  lines.on("line", line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== "object") return;
    if (typeof message.method === "string") {
      if (message.id !== undefined && message.id !== null) {
        write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `method not found: ${message.method}` } });
      }
      return;
    }
    if (message.id === undefined || message.id === null) return;
    const slot = pending.get(message.id);
    if (!slot) return;
    pending.delete(message.id);
    clearTimeout(slot.timer);
    if (message.error) {
      const data = message.error.data && typeof message.error.data === "object" ? message.error.data : {};
      slot.reject(Object.assign(new Error(String(message.error.message ?? "host error")), {
        kind: typeof data.kind === "string" ? data.kind : undefined,
        code: message.error.code,
      }));
    } else {
      slot.resolve(message.result);
    }
  });
  lines.on("close", () => {
    closed = true;
    for (const [id, slot] of pending) {
      pending.delete(id);
      clearTimeout(slot.timer);
      slot.reject(Object.assign(new Error("host closed"), { kind: "closed" }));
    }
    finish();
  });
  return { call, done, isClosed: () => closed };
}

async function main() {
  const transport = createTransport();
  const forwarder = new TranscriptForwarder({
    call: transport.call,
    root: hooksRoot(),
    log: message => process.stderr.write(`omp-worker: ${message}\n`),
  });
  const interval = Number(process.env.AOE_OMP_WORKER_POLL_MS) > 0 ? Number(process.env.AOE_OMP_WORKER_POLL_MS) : 1000;
  let polling = false;
  const timer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try { await forwarder.poll(); } catch { /* the next poll retries */ }
    finally { polling = false; }
  }, interval);
  await transport.done;
  clearInterval(timer);
}

function isEntryPoint(argv1, moduleUrl) {
  if (!argv1) return false;
  try { return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl)); } catch { return false; }
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`omp-worker: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
