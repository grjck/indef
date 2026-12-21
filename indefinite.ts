// Indefinite mode: the run does not end until you stop it, inside a path
// scope you approve once.
//
// Two failure modes are handled here.
//
// 1. The run dies mid-plan. omp's own todo reminder (`todo.reminders`, budget
//    `todo.remindersMax`, default 3) is a generic nag with one fixed wording,
//    and once its budget is spent the turn simply ends. That is exactly how a
//    run dies: the model narrates what it is about to do, emits no tool call,
//    `stopReason: "stop"`, and the loop is over. While armed:
//      * `ask` is refused at `tool_call` time, so asking is not reachable;
//      * every terminal `agent_end` is continued immediately with an instruction
//        to act rather than narrate, and to fix whatever it finds broken
//        alongside the work instead of stopping to ask about it;
//      * `stop` and `error` ends are treated identically - neither is an exit.
//
//    That instruction is the silent continuation (SILENT_CONTINUATION): the one omp
//    itself sends for "." - 238 chars against the reminder's 5095, so a run that
//    would have carried on anyway does not pay for it on every turn. The full
//    reminder follows only if the model says nothing at all for 20s, which is
//    also what saves a continuation that was swallowed: without that fallback
//    a swallowed message would end the run silently.
//
//    Armed means armed until YOU stop it. It used to disarm when the todo list
//    emptied; that was wrong in practice, because the served model marks items
//    complete while still having work left, so the mode switched itself off
//    mid-run - and on 2026-10-01 the run then died at 01:42:54 with todos still
//    open and nothing driving the loop. The todo list is now reported as
//    context, not used as a stop condition. Disarms only on a second bare
//    `/indef`, or a user interrupt. There is no automatic continuation-count
//    cutoff.
//
// 2. The run reaches outside where it should not. omp's `tools.approvalMode`
//    defaults to `yolo`, so every tool call already runs unattended and there
//    is no boundary at all. `scope on` adds one: paths inside the approved
//    roots keep running untouched, and anything outside is blocked with a
//    reason omp feeds back to the model, so it re-plans instead of dying.
//
// Why scoping never interrupts you: omp's extension API has no approve
// channel. `tool_call` can only block, and `tool_approval_requested` is
// notify-only - omp falls straight through to the interactive dialog. So the
// approval mode is deliberately left alone (yolo keeps standing, nothing
// prompts mid-session) and the roots are asked for exactly once, when you
// enable them.
//
// 3. The run needs a definition of done that the model cannot talk its way
//    past. `/indef` never exits on its own, which is right interactively
//    and wrong for a job: someone has to watch and kill it by hand. The obvious
//    automatic exit was the todo list, and that failed the same way as before -
//    the model maintains it, so it can mark work done early. So the exit
//    condition is a plan of shell checks the model neither supplies nor edits:
//
//      /indef plan '{"checks":[
//        {"desc":"tests pass","cmd":"npm test"},
//        {"desc":"bundle built","cmd":"test -s dist/bundle.js"}]}'
//
//    Each `cmd` is run with bash; exit 0 means met. The plan is written once, at
//    arming, and there is deliberately no command to edit an armed plan - a
//    re-writable exit condition is the todo-list bug one level down. Only
//    re-running `/indef plan` replaces it, and that is the operator
//    starting a new job. Guiding turns show verified condition results; fallback
//    turns label the last snapshot while fresh verification is still running.
//
//    Mode is an enum: `off`, `on` (never exits), `plan` (exits only when the
//    plan is met). Path scope is orthogonal and works in any of them.
//
// 4. A session the operator wants to come back to can be remembered, and the
//    remembered ones can be reopened in one keystroke. `/indef remember` (no
//    argument) remembers the session you are in, `/indef remember <id>` one you
//    name, `/indef remember all` every session open right now - which is what
//    `/remember` alone says; `/indef forget` and `/indef forget <id|all>` take
//    them back, as does `/forget` alone; `/indef remind` (or `remind all`)
//    opens a terminal window per remembered session in the terminal that is
//    already running, skipping any that is already open. The list is in one
//    file under `$HOME`, shared by every omp process, and nothing expires from
//    it - a session leaves only because the operator asked. `omp remind` in a
//    shell runs the same launcher (see the project's README for the shell
//    function).
//
// 5. `/indef do <message>` arms regular indefinite mode and, when the run is stuck
//    with no open TODOs and no armed plan, continues with that operator message
//    instead of the generic silent continuation.
//
// 6. `/indef then <message>` queues a chained message. It does not arm anything:
//    when the turn fully stops cleanly (an actual answer, not an error or an interruption),
//    the head of the queue is pushed as the next turn; the rest wait for their own clean
//    stops, so successive `then`s run one per turn in the order they were queued. Every
//    other ending - error, abort, an omp-owned continuation, a pending user message, an
//    unfinished job, offline, or an operator stop - breaks the chain: the whole queue
//    is removed and nothing is pushed.
//
// 7. `/indef notify <session_id>` wakes an open session via OMP's agent mesh. An
//    idle sender sends now; during a turn the wakeup waits for a clean stop like
//    `then`, without claiming the next turn. Never reopen or leave mail for a session.
//
// 8. `/indef no-questions [on|off|status]` blocks `ask`/`propose` and injects an
//    autonomous decision directive independently of `/indef` armed status (including
//    when `/indef` is off, e.g. for event-driven sessions that must stay idle between
//    events and resolve incoming turns without user involvement).
//
// Arm with a bare `/indef`, which stops an armed run as well, or start a session
// with `omp --indefinite`. Plan: `/indef plan <json|path>`, `/indef plan status`,
// `/indef plan off`. Scoping: `/indef scope on|off|status|<paths...>`.
// No-questions: `/indef no-questions [on|off|status]` — orthogonal autonomous mode.
// Timed: `/indef hours <N>` — arms like a bare `/indef`, auto-disarms after N hours.
// Do: `/indef do <message>` — arm and continue with that message when stuck with no
// open TODOs and no plan.
// Then: `/indef then <message>` — queue a message; push one per clean stop, in order;
// any error or other break drops the whole queue.
// Notify: `/indef notify <session_id>` — one-way wakeup, only if the window is open.
// Sessions: `/indef remember [id|all]`, `/indef remind [id|all]`,
// `/indef forget [id|all]`; `/remember` and `/forget` are the first and last of
// those with `all` filled in.
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import * as nodePath from "node:path";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const CUSTOM_TYPE = "indefinite";
const SAFE_SESSION_ID = /^[0-9a-fA-F][0-9a-fA-F-]{7,}$/;
const CONTINUATION_TYPE = "indefinite-continuation";
const CONTINUATION_PLAN_TYPE = "indefinite-plan-continuation";
const THEN_TYPE = "indefinite-then";
const NO_QUESTIONS_TYPE = "indefinite-no-questions";
const FLAG = "indefinite";

const NO_QUESTIONS_SYSTEM_NOTE =
  "<no-questions-mode>\n" +
  "Autonomous no-questions mode is ON for this session. No user is available to answer questions or confirm choices.\n" +
  "- Never call `ask` or `propose`, and never end a turn with a question, menu of options, or request for confirmation.\n" +
  "- Decide yourself using the best available judgment, choose the concrete action, and carry it out directly.\n" +
  "</no-questions-mode>";

// Exactly what omp itself sends when the user presses "." or `c`: 112 continuations in
// the sessions, all with this body and `display: false, attribution: "agent"`. The customType
// omp gives its own is "user-continue", but `deliverAs: "nextTurn"` (omp's
// ExtensionSendMessageOptions, distinct from `deliverAs: "followUp"`) is the same delivery.
// `deliverContinuation` below is the one place that sends it; the escalation it arms is the
// same place's safety net.
//
// `display: false` on purpose. A reminder is the fallback, not the normal path: when the
// model kept going on its own (the common case) this message adds nothing the operator
// needs to read, and when it did not, the escalation below is what surfaces it. The
// reminder is still written into the session - only hidden from the transcript the
// operator is watching.
//
// The text is plain - a `<system-notice>` wrapper and a short line: "Continue.  MUST resume
// most recent intent; complete unfinished work.  If interrupted mid-step: resume where stopped.
// NEVER pause to summarize progress, re-confirm plan, or ask whether to proceed; continue."
// and says only "resume". This is the silent continuation. The reminder is ~31 lines and
// 5095 chars of context on every single turn; this is 238. A model that would have kept
// going anyway never needs to read it - so it is what a continuation sends first, and
// SILENT_GRACE_MS is how long that has to produce anything before the reminder follows.
const SILENT_CONTINUATION = "<system-notice>\nContinue.\n\nMUST resume most recent intent; "
  + "complete unfinished work.\nIf interrupted mid-step: resume where stopped.\n"
  + "NEVER pause to summarize progress, re-confirm plan, or ask whether to proceed; "
  + "continue.\n</system-notice>\n";

// Instant OS-level network reachability check (0 packets sent on macOS via `scutil -r`).
// Fails open as `true` on errors or non-macOS hosts so offline unit tests never misfire.
export function isNetworkOnline(): boolean {
  const override = process.env.PI_INDEFINITE_NETWORK_STATE?.trim().toLowerCase();
  if (override === "offline" || override === "0" || override === "false") return false;
  if (override === "online" || override === "1" || override === "true") return true;
  if (process.platform !== "darwin") return true;
  try {
    const res = spawnSync("/usr/sbin/scutil", ["-r", "1.1.1.1"], {
      encoding: "utf8",
      timeout: 2_000,
    });
    if ((res.stdout || "").trim().startsWith("Not Reachable")) return false;
  } catch {
    return true;
  }
  return true;
}

// Event-driven macOS `scutil n.watch` subscription (0% CPU push notification on Wi-Fi/route
// changes) plus a low-frequency fallback timer only while paused offline.
function subscribeNetworkOnline(onChange: () => void): () => void {
  let stopped = false;
  let child: ReturnType<typeof spawn> | undefined;
  const fallbackMs = process.env.PI_INDEFINITE_FAST === "1" ? 40 : 30_000;
  if (process.platform === "darwin" && !process.env.PI_INDEFINITE_NETWORK_STATE) {
    try {
      child = spawn("/usr/sbin/scutil", [], { stdio: ["pipe", "pipe", "ignore"] });
      child.unref?.();
      child.stdout?.on("data", () => { if (!stopped) onChange(); });
      child.on("error", () => {});
      child.stdin?.write(
        "n.add State:/Network/Global/IPv4\n"
        + "n.add State:/Network/Global/IPv6\n"
        + "n.watch\n",
      );
    } catch {
      child = undefined;
    }
  }
  const timer = setInterval(() => { if (!stopped) onChange(); }, fallbackMs);
  timer.unref?.();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (child && !child.killed) {
      try { child.kill("SIGTERM"); } catch {}
    }
  };
}

function networkSettleMs(): number {
  return process.env.PI_INDEFINITE_FAST === "1" ? 20 : 2_000;
}
// How long the model has to answer a silent continuation before the reminder is sent
// after it. Long enough that a turn which is thinking, streaming or running tools is
// never escalated over (20s is many seconds of first token on a slow model), short
// enough that a continuation which was swallowed entirely does not stall the run.
function silentGraceMs(): number {
  return process.env.PI_INDEFINITE_FAST === "1" ? 200 : 20_000;
}
function silentPollMs(): number {
  return process.env.PI_INDEFINITE_FAST === "1" ? 10 : 500;
}

// Exactly what a continuation needs of a handler context: the branch to read, somewhere to
// report to, and whether a turn is running. Nothing else is touched here, so the type says
// that instead of `any`.
type ContinuationCtx = {
  sessionManager: { getBranch: () => Entry[] };
  ui: { notify: (message: string, level?: "info" | "warning") => void };
  isIdle?: () => boolean;
};

// The three states of the continuation loop. `plan` is the only one with an
// automatic exit, and that exit is the plan completing.
type Mode = "off" | "on" | "plan";

function defaultRoots(base = process.cwd()): string[] {
  return [...new Set(normalizeRoots([base, "/tmp"], base))];
}

// --- completion plan -------------------------------------------------------------
//
// `/indef plan <json>` arms a mode whose ONLY exit is the plan itself.
//
// Why this exists. `/indef` on its own never exits by itself, which is
// right for interactive work and wrong for a job with a definition of done: the
// operator has to watch the run and kill it when they judge it finished. The
// earlier attempt at an automatic exit was the todo list, and that was wrong -
// the served model marks items complete while still having work left, so the
// mode switched itself off mid-run (the 2026-10-01 run died with todos still
// open). So the exit condition cannot be anything the model maintains.
//
// Instead it is a list of shell conditions the model cannot touch:
//
//   { "checks": [ { "id": "...", "desc": "...", "cmd": "test -f a && test -f b" } ] }
//
// Each `cmd` is run with the shell; exit 0 means that condition is met. They
// are evaluated at arming, before terminal stops, and by recurring plan polls.
// The plan is complete only when every condition passes in one evaluation.
//
//   * Immutability. The plan is written once, into the session store, and the
//     model has no tool that can reach it - the checks are commands *we* run,
//     never ones it supplies per turn. There is deliberately no "edit plan"
//     path, not even one gated behind confirmation: a re-writable exit
//     condition is the same bug as the todo list, one level down.
//   * Re-arming resets it. `/indef plan` again replaces the plan, because
//     that is the operator explicitly starting a new job, not the model
//     negotiating its way to an early exit.

type Check = { id?: string; desc?: string; cmd: string };

type Plan = { checks: Check[] };

// Conditions run at arming, awaited stops, fallback notifications and periodic
// rechecks. A hung
// command would otherwise wedge the operator with no way out but Ctrl-C, so
// each one is bounded.
//
// Read at call time, not at module load: a test (or the operator) that lowers
// the budget mid-session must take effect on the very next check. Capturing it
// in a const at import time silently ignored that and gave the full 30s.
function checkTimeoutMs(): number {
  const raw = process.env.PI_INDEFINITE_PLAN_CHECK_TIMEOUT_MS ?? process.env.PI_PLAN_CHECK_TIMEOUT_MS;
  const n = raw == null ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
}

// Hard ceiling on plan size, so a malformed paste cannot spawn thousands of
// shells on the next turn.
const MAX_CHECKS = 200;

// Recurring plan poll interval; completion can occur without another model turn.
function recheckMs(): number {
  const n = Number(process.env.PI_INDEFINITE_PLAN_RECHECK_MS ?? process.env.PI_PLAN_RECHECK_MS ?? 2_000);
  return Number.isFinite(n) && n > 0 ? n : 2_000;
}

function unquote(s: string): string {
  const t = s.trim();
  // The documented form is `/indef plan '{"checks":[...]}'`, so the JSON
  // arrives wrapped in whatever quoting the shell or CLI preserved. Without
  // this the leading quote hides the `{` and every plan was mistaken for a
  // filename.
  if (t.length >= 2) {
    const a = t[0];
    const b = t[t.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'") || (a === "`" && b === "`")) {
      return t.slice(1, -1).trim();
    }
  }
  return t;
}


function span(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

type RememberedSession = { id: string; cwd: string; title: string; rememberedAt?: string };

function indefiniteDir(): string {
  return process.env.PI_INDEFINITE_DIR?.trim()
    || join(process.env.HOME || homedir(), ".omp/agent/indefinite");
}

function rememberedFile(): string {
  return process.env.PI_INDEFINITE_REMEMBERED?.trim() || join(indefiniteDir(), "remembered.json");
}

function readRemembered(): RememberedSession[] {
  try {
    const parsed = JSON.parse(readFileSync(rememberedFile(), "utf8"));
    const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.sessions) ? parsed.sessions : null;
    if (!items) return [];
    return items.filter((s: unknown): s is RememberedSession => !!s && typeof (s as RememberedSession).id === "string" && SAFE_SESSION_ID.test((s as RememberedSession).id))
      .map((s) => ({
        id: s.id,
        cwd: typeof s.cwd === "string" ? s.cwd : "",
        title: typeof s.title === "string" ? s.title : "",
        ...(typeof s.rememberedAt === "string" ? { rememberedAt: s.rememberedAt } : {}),
      }));
  } catch {
    return [];
  }
}

function updateRemembered(fn: (list: RememberedSession[]) => RememberedSession[]): RememberedSession[] {
  const file = rememberedFile();
  mkdirSync(dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      const fd = openSync(lock, "wx");
      try {
        const next = fn(readRemembered());
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify({ sessions: next }, null, 2)}\n`, "utf8");
        renameSync(tmp, file);
        return next;
      } finally {
        try { closeSync(fd); } catch {}
        try { rmSync(lock); } catch {}
      }
    } catch (error: any) {
      if (error?.code !== "EEXIST" || Date.now() > deadline) throw error;
      try {
        const age = Date.now() - statSync(lock).mtimeMs;
        if (age > 3_000) { rmSync(lock, { force: true }); continue; }
      } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

function remember(session: RememberedSession): RememberedSession {
  const entry = { ...session, rememberedAt: session.rememberedAt ?? new Date().toISOString() };
  updateRemembered((list) => {
    const rest = list.filter((s) => s.id !== entry.id);
    rest.push(entry);
    return rest;
  });
  return entry;
}

function matchRemembered(id: string): RememberedSession | undefined {
  const needle = id.toLowerCase();
  const list = readRemembered();
  const exact = list.filter((s) => s.id.toLowerCase() === needle);
  if (exact.length === 1) return exact[0];
  const partial = list.filter((s) => s.id.toLowerCase().startsWith(needle));
  return partial.length === 1 ? partial[0] : undefined;
}

function describeSession(session: RememberedSession): string {
  const where = session.cwd ? nodePath.basename(session.cwd) : "(folder unknown)";
  return session.title ? `${where} — ${session.title}` : where;
}

function sessionHead(file: string): { cwd: string; title: string } {
  const head = Buffer.allocUnsafe(16 * 1024);
  let size = 0;
  try {
    const fd = openSync(file, "r");
    try { size = readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
  } catch { return { cwd: "", title: "" }; }
  let cwd = "", title = "";
  for (const line of head.subarray(0, size).toString("utf8").split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (!cwd && typeof entry?.cwd === "string") cwd = entry.cwd;
      if (!title && entry?.type === "session" && typeof entry?.title === "string") title = entry.title;
      if (!title && entry?.type === "title" && typeof entry?.title === "string") title = entry.title;
      if (cwd && title) break;
    } catch {}
  }
  return { cwd, title };
}

function sessionFromFile(file: string): RememberedSession {
  const base = nodePath.basename(file);
  const id = base.slice(base.lastIndexOf("_") + 1, base.length - ".jsonl".length);
  const { cwd, title } = sessionHead(file);
  return { id, cwd, title };
}

function selfSession(ctx: any): RememberedSession {
  const id = ctx?.sessionManager?.getSessionId?.() ?? ctx?.sessionManager?.sessionId ?? "";
  const file = ctx?.sessionManager?.getSessionFile?.() ?? "";
  if (file) return sessionFromFile(file);
  if (id) {
    const found = findSessionFile(id);
    if (found) return sessionFromFile(found);
  }
  return { id, cwd: cwd(ctx), title: "" };
}

function findSessionFile(id: string): string {
  const root = process.env.PI_INDEFINITE_SESSIONS?.trim()
    || join(process.env.HOME ?? homedir(), ".omp/agent/sessions");
  const needle = id.toLowerCase();
  const matches: string[] = [];
  try {
    for (const project of readdirSync(root, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      const dir = join(root, project.name);
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".jsonl")) continue;
        const sessionId = name.slice(name.lastIndexOf("_") + 1, name.length - ".jsonl".length).toLowerCase();
        if (sessionId === needle) return join(dir, name);
        if (sessionId.startsWith(needle)) matches.push(join(dir, name));
      }
    }
  } catch {}
  return matches.length === 1 ? matches[0] : "";
}

const POSIX_SHELLS = new Set(["zsh", "bash", "sh", "dash", "ksh"]);

function posixShell(): string {
  const named = process.env.SHELL?.trim();
  if (named && existsSync(named) && POSIX_SHELLS.has(nodePath.basename(named))) return named;
  if (existsSync("/bin/zsh")) return "/bin/zsh";
  if (existsSync("/bin/bash")) return "/bin/bash";
  return "/bin/sh";
}

async function liveSessions(exec: any, self: RememberedSession | null): Promise<RememberedSession[]> {
  if (typeof exec !== "function") return self?.id ? [self] : [];
  const shell = posixShell();
  const run = async (cmd: string) => {
    try { const r = await exec(shell, ["-lc", cmd], { timeout: 5000 }); return String(r?.stdout ?? ""); }
    catch { return ""; }
  };
  const ps = await run("ps -ax -o pid= -o command=");
  const pids: number[] = [];
  for (const line of ps.split("\n")) {
    const entry = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!entry) continue;
    if (!/(^|\/)omp(\s|$)/.test(entry[2])) continue;
    if (entry[2].includes("__omp_worker")) continue;
    pids.push(Number(entry[1]));
  }
  const found = new Map<string, RememberedSession>();
  if (self?.id) found.set(self.id, self);
  if (pids.length > 0) {
    const transcripts = new Set<string>();
    const leases = new Set<string>();
    let pid = "";
    for (const line of (await run(`lsof -Fpn ${pids.map((p) => `-p ${p}`).join(" ")}`)).split("\n")) {
      if (line.startsWith("p")) { pid = line.slice(1); continue; }
      if (!line.startsWith("n") || !pid) continue;
      const path = line.slice(1);
      const projects = path.indexOf("/sessions/");
      if (path.endsWith(".jsonl") && projects >= 0) {
        if (path.slice(projects + "/sessions/".length).split("/").length === 2) transcripts.add(path);
      } else if (path.endsWith(".lock") && path.includes("/session-owners/")) {
        leases.add(path);
      }
    }
    for (const file of transcripts) {
      const session = sessionFromFile(file);
      if (session.id) found.set(session.id, session);
    }
    for (const lease of leases) {
      const id = nodePath.basename(lease).replace(/\.lock$/, "");
      if (!id) continue;
      const file = findSessionFile(id);
      if (file) found.set(id, sessionFromFile(file));
      else if (self && !found.has(id) && self.id === id) found.set(id, self);
    }
  }
  return [...found.values()];
}

// OMP's daemon is shared across profiles. The extension API can start a turn only in
// its own session, so use the existing agents room (daemon v1, mesh v3) for a peer.
function notifyDaemonDir(): string {
  if (process.env.OMP_DAEMON_DIR) return process.env.OMP_DAEMON_DIR;
  const xdg = process.env.XDG_STATE_HOME;
  if (xdg && (process.platform === "darwin" || process.platform === "linux") && existsSync(join(xdg, "omp"))) {
    return join(xdg, "omp/run/daemon");
  }
  return join(homedir(), process.env.PI_CONFIG_DIR || ".omp", "run/daemon");
}

function connectNotifyDaemon(dir: string) {
  const tcp = process.env.OMP_DAEMON_TCP?.trim();
  if (!tcp) return createConnection({ path: join(dir, "daemon.sock") });
  // Never forward the local daemon token to a remote host.
  const address = /^(127\.0\.0\.1|localhost|\[::1\]|::1):(\d{1,5})$/.exec(tcp);
  if (!address || +address[2] < 1 || +address[2] > 65535) throw new Error("OMP_DAEMON_TCP must be a loopback host:port");
  return createConnection({ host: address[1].includes(":") ? "::1" : "127.0.0.1", port: +address[2] });
}

type NotifyPeer = { pid: number; sessionId: string };

function notifyTarget(peers: NotifyPeer[], id: string): NotifyPeer {
  const matches = peers.filter((p) => Number.isSafeInteger(p?.pid) && p.pid > 0 &&
    typeof p.sessionId === "string" && SAFE_SESSION_ID.test(p.sessionId) && p.sessionId.toLowerCase().startsWith(id));
  const exact = matches.filter((p) => p.sessionId.toLowerCase() === id);
  const candidates = exact.length ? exact : matches;
  if (!candidates.length) throw new Error("session not open or cross-instance messaging disabled");
  if (candidates.length !== 1) throw new Error(`ambiguous session id — ${candidates.map((p) => p.sessionId).join(", ")}`);
  return candidates[0];
}

async function wakeOpenSession(id: string, source: string): Promise<string> {
  const dir = notifyDaemonDir();
  const token = readFileSync(join(dir, "token"), "utf8").trim();
  if (!token) throw new Error("OMP daemon unavailable");
  const socket = connectNotifyDaemon(dir);
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  const frames = lines[Symbol.asyncIterator]();
  const send = (frame: object) => socket.write(`${JSON.stringify(frame)}\n`);
  const read = async () => {
    const line = await frames.next();
    if (line.done) throw new Error("OMP connection closed — delivery unconfirmed");
    return JSON.parse(line.value);
  };
  const timer = setTimeout(() => socket.destroy(new Error("OMP timed out — delivery unconfirmed")),
    process.env.PI_INDEFINITE_FAST === "1" ? 500 : 10_000);
  try {
    // Room members are keyed by pid: reusing process.pid would disconnect OMP's own
    // tunnel. Keep a stable sender outside the OS pid range so wake limits still apply.
    send({ v: 1, token, client: { pid: 1_000_000_000 + process.pid, build: "indef-notify", exe: [] } });
    const welcome = await read();
    if (welcome?.error) throw new Error(welcome.error);
    if (welcome?.v !== 1 || welcome.caps?.agents !== 3) throw new Error("incompatible OMP daemon or agent mesh");

    // Attach by identity, never `open`: no new room, lease, or advertised session.
    send({ id: "join", op: "attach", unit: { kind: "agents", scope: { kind: "global" }, key: "room" } });
    const joined = await read();
    if (joined?.id !== "join" || joined.ok !== true) throw new Error(joined?.error || "OMP agent mesh unavailable");
    const roster = await read();
    if (roster?.t !== "roster" || !Array.isArray(roster.peers)) throw new Error("invalid OMP agent roster");
    const target = notifyTarget(roster.peers, id);
    send({
      t: "send", id: "wake", toPid: target.pid, to: "Main", from: "Main",
      body: `Operator wakeup via /indef notify from session ${source}. Check for pending work in this session. No reply is needed.`,
    });
    // Further roster changes are not another invitation to send.
    for (;;) {
      const frame = await read();
      if (frame?.t !== "receipt" || frame.id !== "wake") continue;
      const { outcome, error } = frame.receipt ?? {};
      if (outcome === "failed") throw new Error(error || "delivery failed");
      if (outcome !== "woken" && outcome !== "injected" && outcome !== "revived") throw new Error("delivery unconfirmed");
      return `${target.sessionId} (${outcome})`;
    }
  } finally {
    clearTimeout(timer);
    lines.close();
    socket.destroy();
  }
}

// One live tunnel per sender, including overlapping operator commands.
let notifyTail = Promise.resolve();
function sendWakeup(ctx: ExtensionContext, id: string): Promise<void> {
  const source = ctx?.sessionManager?.getSessionId?.() ?? (ctx?.sessionManager as any)?.sessionId ?? "unknown";
  notifyTail = notifyTail.then(async () => {
    try {
      const result = await wakeOpenSession(id, source);
      notify(ctx, `Indefinite notify → ${result}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const reason = code === "ENOENT" || code === "ECONNREFUSED" ? "OMP daemon unavailable"
        : error instanceof Error ? error.message : String(error);
      notify(ctx, `Indefinite notify ${id}: ${reason}`, "warning");
    }
  });
  return notifyTail;
}

function subVerbCompletions(
  verb: string,
  tokens: string[],
  scope: { on: boolean; roots: string[]; plan: boolean; noQuestions: boolean },
): { label: string; value: string; description: string }[] | null {
  const typed = (tokens[tokens.length - 1] ?? "").toLowerCase();
  const head = tokens.slice(0, -1);
  const items: { label: string; value: string; description: string }[] = [];
  const push = (label: string, word: string, description: string, marked = false) => {
    if (!label.startsWith(typed)) return;
    items.push({ label: marked ? `${label} ✓` : label, value: [...head, word].join(" "), description });
  };
  const bare = typed === "";
  if (verb === "scope") {
    if (bare) items.push({ label: verb, value: head.join(" "), description: "Ask which roots to allow, then turn the scope on" });
    push("on", "on", "Ask for the roots to allow, then block everything outside them", scope.on);
    push("off", "off", "Turn it off: every tool call is auto-approved again", !scope.on);
    push("status", "status", "Report whether the scope is on and which roots it allows");
    for (const root of scope.roots.filter((path) => !/\s/.test(path))) push(root, root, scope.on ? "allowed right now" : "allowed the last time it was on");
    return items.length > 0 ? items : null;
  }
  if (verb === "no-questions") {
    if (bare) {
      items.push({
        label: verb,
        value: head.join(" "),
        description: `Toggle autonomous no-questions mode (currently ${scope.noQuestions ? "on" : "off"})`,
      });
    }
    push("on", "on", "Block ask/propose and force autonomous decisions regardless of /indef status", scope.noQuestions);
    push("off", "off", "Allow the model to ask questions again (unless /indef itself is armed)", !scope.noQuestions);
    push("status", "status", "Report whether no-questions mode is on or off");
    return items.length > 0 ? items : null;
  }
  if (verb === "plan") {
    push("status", "status", scope.plan ? "List the armed plan's conditions and the commands that check them" : "Report the mode — no plan is armed");
    push("off", "off", scope.plan ? "Stop the run: the plan is the only exit, and this is it" : "Stop the run — only while a plan is armed");
    return items.length > 0 ? items : null;
  }
  if (verb === "hours") {
    for (const n of ["1", "2", "4", "8"]) push(n, n, `Arm for ${n} hour${n === "1" ? "" : "s"}, then stop automatically`);
    return items.length > 0 ? items : null;
  }
  return null;
}
function parsePlan(raw: string, base: string): Plan | { error: string } {
  const text = unquote(raw);
  if (!text) return { error: "plan is empty — give JSON, a path to a JSON file, or `status`" };
  let data: unknown;
  if (text.startsWith("{")) {
    try {
      data = JSON.parse(text);
    } catch (e) {
      return { error: `plan is not valid JSON: ${(e as Error).message}` };
    }
  } else {
    // A path to a file, so a long plan does not have to survive a paste.
    let body: string;
    try {
      body = readFileSync(nodePath.resolve(base, text.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")), "utf8");
    } catch (e) {
      return { error: `not JSON and not readable as a file: ${(e as Error).message}` };
    }
    try {
      data = JSON.parse(body);
    } catch (e) {
      return { error: `${text} does not contain valid JSON: ${(e as Error).message}` };
    }
  }
  const obj = data as { checks?: unknown } | null;
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.checks)) {
    return { error: 'plan needs a "checks" array' };
  }
  if (obj.checks.length === 0) return { error: "plan has no checks" };
  if (obj.checks.length > MAX_CHECKS) return { error: `plan has ${obj.checks.length} checks, limit is ${MAX_CHECKS}` };
  const checks: Check[] = [];
  for (const [i, c] of obj.checks.entries()) {
    const item = c as { id?: unknown; desc?: unknown; cmd?: unknown };
    if (!item || typeof item.cmd !== "string" || !item.cmd.trim()) {
      return { error: `checks[${i}] needs a non-empty "cmd"` };
    }
    checks.push({
      cmd: item.cmd,
      ...(typeof item.id === "string" ? { id: item.id } : {}),
      ...(typeof item.desc === "string" ? { desc: item.desc } : {}),
    });
  }
  return { checks };
}

function label(check: Check, index: number): string {
  return check.desc || check.id || `check ${index + 1}`;
}

type Outcome = { ok: boolean; name: string; detail: string };

// Async on purpose. `spawnSync` can bound the wait but not the lifetime: it
// kills only bash, so a grandchild the check spawned (a `sleep`, a test runner)
// survives, keeps the stdio pipe open, and — measured — went on to run to
// completion after the timeout fired. `detached` + `kill(-pid)` kills the whole
// process group, which is the only thing that actually reaps it.
function runCheck(cmd: string, cwd: string, budget: number): Promise<Outcome | null> {
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let child: ReturnType<typeof spawn>;
    try {
      const checkShell = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
      child = spawn(checkShell, ["-c", cmd], {
        cwd,
        detached: true, // own process group, so the timeout can kill all of it
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ ok: false, name: "", detail: `did not run: ${(e as Error).message}` });
      return;
    }
    const finish = (o: Outcome | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(o);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    }, budget);
    child.stdout?.on("data", (d) => {
      if (stdout.length < 64_000) stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      if (stderr.length < 64_000) stderr += String(d);
    });
    child.on("error", (e) =>
      finish({ ok: false, name: "", detail: `did not run: ${(e as Error).message}` }),
    );
    child.on("close", (code, signal) => {
      if (timedOut) {
        // Plain words, not "spawnSync /bin/bash ETIMEDOUT": the operator (and
        // the model reading the reminder) needs to know their command hung.
        finish({ ok: false, name: "", detail: `still running after ${budget}ms - treated as unmet` });
        return;
      }
      if (signal) {
        finish({ ok: false, name: "", detail: `killed by ${signal} after ${Date.now() - started}ms` });
        return;
      }
      if (code === 0) {
        finish({ ok: true, name: "", detail: "met" });
        return;
      }
      const out = (stderr || stdout).trim().split("\n").filter(Boolean).slice(-2).join(" / ");
      // The exit code is kept: "did not run" and "ran and said no" are
      // different failures, and the model acts differently on them.
      finish({ ok: false, name: "", detail: `exit ${code}${out ? `: ${out.slice(0, 300)}` : ""}` });
    });
  });
}

// `capMs` is what is left of the caller's budget. Without it a single check can outlast the
// hook it runs in, which is exactly what the budget is there to prevent.
async function evaluate(check: Check, index: number, cwd: string, capMs?: number): Promise<Outcome> {
  const name = label(check, index);
  const budget = capMs === undefined ? checkTimeoutMs() : Math.max(1, Math.min(checkTimeoutMs(), capMs));
  const r = await runCheck(check.cmd, cwd, budget);
  return { ok: r?.ok ?? false, name, detail: r?.detail ?? "no result" };
}

// Sequential on purpose. Checks are shell commands against one working
// directory, and running them in parallel would make overlapping temp files and
// half-written artifacts much easier to hit than the latency is worth.
//
// `deadline` bounds the whole pass. `session_stop` is an awaited hook and omp cuts a handler
// off after 30s, so a plan of N checks that each take up to `checkTimeoutMs()` (30s by
// default) could not finish inside it: the handler would be killed mid-await and the mode
// would stop driving itself with nothing on screen to say why. Whatever has not run by the
// deadline is reported as deferred, and the recheck outside the handler evaluates it with
// no deadline at all.
const PLAN_HOOK_BUDGET_MS = 20_000;

async function evaluateAll(plan: Plan, cwd: string, deadline?: number): Promise<Outcome[]> {
  const out: Outcome[] = [];
  for (const [i, c] of plan.checks.entries()) {
    if (deadline !== undefined && Date.now() >= deadline) {
      out.push({ ok: false, name: label(c, i), detail: "not evaluated yet — deferred to the next check" });
      continue;
    }
    out.push(await evaluate(c, i, cwd, deadline === undefined ? undefined : deadline - Date.now()));
  }
  return out;
}

// `ok - name - detail` per check, so the model can read its own state from the
// reminder without having to re-derive it.
function renderPlan(outcomes: Outcome[]): string {
  const met = outcomes.filter((o) => o.ok).length;
  return [
    `Plan: ${met}/${outcomes.length} condition(s) met.`,
    ...outcomes.map((o) => `- ${o.ok ? "[x]" : "[ ]"} ${o.name} - ${o.detail}`),
  ].join("\n");
}

// --- path scope -----------------------------------------------------------------

// Tools whose effect is confined to a path we can name.
const PATH_TOOLS = new Set(["read", "write", "edit", "ast_edit", "glob", "grep", "lsp"]);


function canonicalPath(target: string, base = process.cwd(), depth = 0): string {
  if (depth > 40) throw new Error("symlink loop");
  const abs = nodePath.resolve(base, target.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
  try {
    return realpathSync(abs);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    const parent = nodePath.dirname(abs);
    if (parent === abs) throw error;
    try {
      if (lstatSync(abs).isSymbolicLink()) return canonicalPath(nodePath.resolve(parent, readlinkSync(abs)), base, depth + 1);
    } catch (probeError) {
      if (!(probeError instanceof Error) || !("code" in probeError) || probeError.code !== "ENOENT") throw probeError;
    }
    return nodePath.join(canonicalPath(parent, base, depth + 1), nodePath.basename(abs));
  }
}

function normalizeRoots(roots: string[], base = process.cwd()): string[] {
  return roots.map((r) => canonicalPath(r, base));
}

function inside(target: string, roots: string[], base = process.cwd()): boolean {
  try {
    const abs = canonicalPath(target, base);
    return roots.some((r) => abs === r || abs.startsWith(r.endsWith(nodePath.sep) ? r : r + nodePath.sep));
  } catch {
    return false;
  }
}

// Recursive tools may encounter symlinks not present in the literal target.
// Refuse traversable symlink trees rather than trust each tool's follow policy.
function treeViolation(target: string, roots: string[]): string | null {
  try {
    if (!statSync(target).isDirectory()) return null;
    const pending = [target];
    while (pending.length) {
      const dir = pending.pop()!;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = nodePath.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          let targetIsDir = false;
          try {
            targetIsDir = statSync(path).isDirectory();
          } catch (linkError) {
            if (!(linkError instanceof Error) || !("code" in linkError) || linkError.code !== "ENOENT") {
              return `recursive target contains an uninspectable symlink: ${path}`;
            }
          }
          if (!inside(path, roots) || targetIsDir) {
            return `recursive target contains an unsafe symlink: ${path}`;
          }
        } else if (entry.isDirectory()) {
          pending.push(path);
        }
      }
    }
    return null;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    return "recursive target could not be inspected";
  }
}

function outsideReason(label: string, value: string, roots: string[]): string {
  return (
    `Blocked by path scope: ${label} ${JSON.stringify(value)} resolves outside the approved roots ` +
    `(${roots.join(", ")}). Use a path inside one of them. If you genuinely need this path, ask ` +
    `the user to widen the scope with \`/indef scope\`. Do not retry the same path.`
  );
}



type Task = { content: string; status: string };
type Phase = { name: string; tasks: Task[] };
type Open = { phase: string; task: Task };
const OPEN = new Set(["pending", "in_progress"]);

type Entry = {
  id?: string;
  type?: string;
  customType?: string;
  data?: { phases?: unknown; armed?: unknown };
  message?: {
    role?: string;
    stopReason?: string;
    toolName?: string;
    isError?: boolean;
    details?: { op?: string; phases?: unknown };
  };
};

type Stored = {
  mode?: Mode;
  armed?: boolean;
  continuations?: number;
  scopeOn?: boolean;
  roots?: string[];
  // Independent of `mode`: blocks `ask`/`propose` and injects autonomous directive even when off.
  noQuestions?: boolean;
  // The plan is stored in the session, not read from a file the model can
  // write, and is never accepted from a tool call.
  plan?: Plan;
  hoursUntil?: string;
  // `/indef do <message>`: continuation text used when the run is stuck with no
  // open TODOs and no plan. Operator-supplied; not model-editable.
  doMessage?: string;
  // `/indef then <message>`: messages pushed one per clean stop, head first.
  thenQueue?: string[];
  // Legacy single message, read when `thenQueue` is absent (sessions armed by an older build).
  thenMessage?: string;
};

// Same reader the runtime itself uses: newest `user_todo_edit` custom entry,
// else the newest non-view `todo` tool result.
function readPhases(branch: Entry[]): Phase[] {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!entry) continue;
    if (entry.type === "custom" && entry.customType === "user_todo_edit") {
      const phases = entry.data?.phases;
      if (Array.isArray(phases)) return phases as Phase[];
      continue;
    }
    if (entry.type === "message" && entry.message?.role === "toolResult") {
      const message = entry.message;
      if (message.toolName !== "todo" || message.isError) continue;
      if (message.details?.op === "view") continue;
      const phases = message.details?.phases;
      if (Array.isArray(phases)) return phases as Phase[];
    }
  }
  return [];
}

function openTasks(phases: Phase[]): Open[] {
  const out: Open[] = [];
  for (const phase of phases) {
    for (const task of phase?.tasks ?? []) {
      if (task && OPEN.has(task.status)) out.push({ phase: phase.name, task });
    }
  }
  return out;
}

function render(open: Open[]): string {
  return open.map(({ phase, task }) => `- ${phase} / ${task.content}`).join("\n");
}

function reminder(open: Open[], attempt: number, planState?: string): string {
  const head = planState
    ? "INDEFINITE MODE is armed on a completion plan. You stopped before the plan was met."
    : open.length
      ? `INDEFINITE MODE is armed. You stopped with ${open.length} open todo item(s).`
      : "INDEFINITE MODE is armed. You stopped.";
  return [
    "<system-reminder>",
    head,
    planState ? [planState, ""].join("\n") : "",
    open.length ? ["Still open:", render(open), ""].join("\n") : "",
    "This turn:",
    "1. Make tool calls. A reply with no tool call ends nothing - it just stops again.",
    "2. Do not ask the user anything, and do not claim you have no tools or no",
    "   execution channel: you do. Decide and proceed.",
    "3. Do not summarise, plan, or report instead of acting.",
    "4. Fix anything broken you find as part of the same work; never stop to ask.",
    planState
      ? "5. The plan above is the ONLY exit. Work the unchecked conditions directly; do"
        + " not summarise progress, and do not try to change the plan."
      : "5. Mark finished work with `todo`, and add a todo for what is still outstanding.",
    "",
    planState
      ? `Repeats (${attempt}) until every plan condition is met.`
      : `Repeats (${attempt}) until you switch it off.`,
    "</system-reminder>",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function branchOf(ctx: any): Entry[] {
  try {
    return (ctx.sessionManager.getBranch() ?? []) as Entry[];
  } catch {
    return [];
  }
}

// Plan conditions are shell commands, so the working directory matters: a check
// like `test -f package.json` means nothing from the wrong
// place. Prefer the session's cwd, fall back to ours.
function cwd(ctx: any): string {
  const candidates = [ctx?.cwd, ctx?.workingDirectory, ctx?.sessionManager?.cwd, process.cwd()];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c;
  }
  return process.cwd();
}

function envDisabled(): boolean {
  const v = (process.env.PI_INDEFINITE_DISABLE ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

// Newest of {our injected notice, a user message, an assistant turn}. If it is our notice, the
// model has not acted on it yet and a second one would only stack up. A user message (human or
// extension-injected via sendUserMessage) starts fresh work and supersedes an unanswered silent
// continuation. An assistant entry whose own id is the one `injectedAfter` names is the turn
// the notice was injected after, so nothing has been produced since either - which is the whole
// question when the notice went to omp instead of being sent here, and left nothing of its own
// on the branch.
function awaitingAction(branch: Entry[], injectedAfter?: string): boolean {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!entry) continue;
    if (entry.customType === CONTINUATION_TYPE || entry.customType === CONTINUATION_PLAN_TYPE) return true;
    if (entry.type === "message" && entry.message?.role === "user") return false;
    if (entry.type === "message" && entry.message?.role === "assistant") {
      return injectedAfter !== undefined && entry.id === injectedAfter;
    }
  }
  return false;
}

function lastAssistant(branch: Entry[]): Entry | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type === "message" && entry.message?.role === "assistant") return entry;
  }
  return undefined;
}

// `agent_end` carries the assistant message even when the branch has not committed it yet.
function eventAssistantId(event: unknown): string | undefined {
  if (!event || typeof event !== "object" || !("message" in event)) return undefined;
  const message: unknown = event.message;
  if (!message || typeof message !== "object" || !("id" in message)) return undefined;
  return typeof message.id === "string" ? message.id : undefined;
}

// Re-run the plan shortly after an early return, so an exit is never missed
// because no further model turn happens to occur. Cancellable, and a no-op in
// every mode but `plan`.
function notify(ctx: any, message: string, level: "info" | "warning" = "info"): void {
  try {
    ctx?.ui?.notify?.(message, level);
  } catch {}
}

// Operator-facing view of the exact text about to be handed to omp as the next turn.
// Nothing sent to the model changes: no second message, no payload marker, no renderer,
// no host patch — one plain `ui.notify` with the same string, so a bare install works
// in every host mode after a restart.
function showInjection(ctx: Parameters<typeof notify>[0], source: "do" | "then" | "plan", text: string): void {
  notify(ctx, `Indefinite ${source} → injecting next turn:\n${text}`);
}


type ExitLogJob = {
  id?: string;
  type?: string;
  label?: string;
  state?: string;
  durationMs?: number;
  source?: string;
};

function boundedValue(value: unknown, max = 500): string | undefined {
  if (value === undefined || value === null) return undefined;
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function responseText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(responseText).filter(Boolean).join("\n");
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).map(responseText).filter(Boolean).join("\n");
  }
  return "";
}

function responseShape(text: string, assistant: any): string {
  const calls = assistant?.message?.toolCalls
    ?? assistant?.toolCalls
    ?? (Array.isArray(assistant?.message?.content)
      ? assistant.message.content.filter((part: any) => part?.type === "toolCall" || part?.type === "tool_call")
      : []);
  if (Array.isArray(calls) && calls.length > 0) return "structured_tool_call";
  if (!/(?:<tool_call>|Tool\s*Call|TOOL\s*CALL|\"calls\"\s*:|\bcalls\s*:\s*\[)/i.test(text)) return "text";
  try {
    JSON.parse(text);
    return "tool_call_text";
  } catch {
    return "tool_call_text_malformed";
  }
}

function appendExitLog(record: Record<string, unknown>): void {
  try {
    const override = process.env.PI_INDEFINITE_EXIT_LOG?.trim();
    const target = override || join(indefiniteDir(), "exits.jsonl");
    mkdirSync(nodePath.dirname(target), { recursive: true });
    appendFileSync(target, `${JSON.stringify(record)}\n`, "utf8");
  } catch {}
}

function normalizedJobContext(...sources: any[]): ExitLogJob[] {
  const jobs: ExitLogJob[] = [];
  const seen = new Set<string>();
  const add = (value: unknown, source: string, state?: string, label?: string): void => {
    if (!Array.isArray(value)) return;
    for (const raw of value.slice(0, 20)) {
      if (!raw || typeof raw !== "object") continue;
      const job = raw as Record<string, any>;
      const id = boundedValue(job.jobId ?? job.id, 120);
      const normalized: ExitLogJob = {
        ...(id ? { id } : {}),
        ...(boundedValue(job.type ?? job.kind, 80) ? { type: boundedValue(job.type ?? job.kind, 80) } : {}),
        ...(boundedValue(job.label ?? label, 160) ? { label: boundedValue(job.label ?? label, 160) } : {}),
        ...(boundedValue(job.state ?? job.status ?? state, 80) ? { state: boundedValue(job.state ?? job.status ?? state, 80) } : {}),
        ...(typeof (job.durationMs ?? job.elapsedMs) === "number" ? { durationMs: job.durationMs ?? job.elapsedMs } : {}),
        source,
      };
      const key = `${normalized.id ?? ""}|${normalized.label ?? ""}|${normalized.state ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      jobs.push(normalized);
      if (jobs.length === 20) return;
    }
  };

  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    add(source.backgroundJobs, "backgroundJobs", "running", "Background job");
    add(source.runningJobs, "runningJobs", "running", "Background job");
    add(source.asyncJobs, "asyncJobs");
    add(source.jobs, "jobs");
    const details = source.details;
    if (details && typeof details === "object") {
      add(details.backgroundJobs, "details.backgroundJobs", "running", "Background job");
      add(details.runningJobs, "details.runningJobs", "running", "Background job");
      add(details.jobs, "details.jobs");
    }
    const text = responseText(source.content);
    const match = /\bBackground job\s+([^\s<]+)\s+has\s+(completed|failed|started)\b/i.exec(text);
    if (match) {
      add([{ jobId: match[1], state: match[2].toLowerCase(), label: "Background job" }], "notice");
    }
  }
  return jobs;
}

function toolContext(branch: any[]): Record<string, unknown> | undefined {
  let result: any;
  let call: any;
  for (let index = branch.length - 1; index >= 0; index--) {
    const message = branch[index]?.message;
    if (!result && (message?.role === "toolResult" || message?.role === "tool-result")) result = message;
    const calls = message?.toolCalls ?? branch[index]?.toolCalls;
    if (!call && Array.isArray(calls) && calls.length > 0) call = calls[calls.length - 1];
    if (!call && Array.isArray(message?.content)) {
      call = [...message.content].reverse().find((part: any) => part?.type === "toolCall" || part?.type === "tool_call");
    }
    if (result && call) break;
  }
  if (!result && !call) return undefined;
  return {
    ...(boundedValue(result?.toolName ?? call?.name ?? call?.toolName, 120) ? { name: boundedValue(result?.toolName ?? call?.name ?? call?.toolName, 120) } : {}),
    ...(boundedValue(result?.toolCallId ?? call?.id ?? call?.callId, 160) ? { id: boundedValue(result?.toolCallId ?? call?.id ?? call?.callId, 160) } : {}),
    ...(typeof result?.isError === "boolean" ? { isError: result.isError } : {}),
    ...(boundedValue(call?.arguments ?? call?.input ?? call?.args, 500) ? { arguments: boundedValue(call?.arguments ?? call?.input ?? call?.args, 500) } : {}),
    ...(boundedValue(result?.content ?? result?.result ?? result?.output, 500) ? { result: boundedValue(result?.content ?? result?.result ?? result?.output, 500) } : {}),
  };
}

function normalizeExitDecision(value: string): string {
  if (/completion plan/i.test(value)) return "plan_complete";
  if (/interrupt/i.test(value)) return "interrupt";
  return value;
}

export default function indefinite(pi: ExtensionAPI): void {
  const api = pi as unknown as Record<string, any>;
  const call = (name: string, ...args: any[]): any => {
    const fn = api?.[name];
    if (typeof fn !== "function") return undefined;
    try { return fn.apply(api, args); } catch { return undefined; }
  };
  const logLoaded = (msg: string): void => { try { api?.logger?.info?.(msg); } catch {} };

  call("setLabel", "Indefinite");
  logLoaded("Indefinite extension loaded (/indef, --indefinite)");

  let mode: Mode = "off";
  // Invalidates check results across operator commands and session changes.
  let generation = 0;
  let continuations = 0;
  // Id of the assistant turn that was current when we last injected, so a second
  // `agent_end` for the *same* turn cannot double-inject.
  let injectedAfter: string | undefined;
  // Path scope and no-questions are independent of the continuation loop: any can be on alone.
  let scopeOn = false;
  let roots: string[] = defaultRoots();
  let noQuestions = false;
  // Set only by the operator, once per arming. `null` means `mode !== "plan"`.
  let plan: Plan | null = null;
  let planReport: string | undefined;
  // The recheck timer fires outside any handler, so it needs its own handle to
  // the context. Captured at arming, cleared on disarm.
  let recheckCtx: any = null;
  // The window this process is in. Captured at session start because the completion popup
  // gets no context of its own, and refreshed by every command that enumerates windows.
  let thisWindow: RememberedSession | null = null;

  // A pending re-check, cancelled on every disarm. Declared here rather than at
  // module scope because it closes over `mode` and `plan` — as module state it
  // could not see them and threw "ReferenceError: mode is not defined" from the
  // timer.
  let recheck: ReturnType<typeof setTimeout> | undefined;
  let recheckActive: number | undefined;
  // `/indef hours` arms the normal mode with a deadline: the timer below disarms it.
  let hoursUntil: string | undefined;
  let hoursTimer: ReturnType<typeof setTimeout> | undefined;
  // `/indef do <message>`: when stuck with no open TODOs and no plan, continue with this.
  let doMessage: string | undefined;
  // `/indef then <message>`: pushed one per clean terminal stop, in queue order.
  let thenQueue: string[] = [];
  // Notifications belong to this live turn only, never to a future resume.
  const pendingNotifications = new Set<string>();
  // Assistant turn whose head was already delivered. Both hooks can observe the same stop,
  // and the next queued message must wait for the turn the first one started. `agent_end`
  // carries the message id even when the branch has not committed it, so keep both: a check
  // without an event id (session_stop) falls back to the branch.
  let thenDeliveredFor: string | undefined;
  let thenDeliveredBranchId: string | undefined;

  // The last disarm, kept for `/indef status`.
  let lastStop: { reason: string; at: string; was: Mode } | undefined;
  let silentWatch: AbortController | undefined;
  let networkPaused = false;
  let networkUnsub: (() => void) | undefined;
  let networkResumeTimer: ReturnType<typeof setTimeout> | undefined;

  function clearNetworkPause(): void {
    networkPaused = false;
    if (networkResumeTimer) { clearTimeout(networkResumeTimer); networkResumeTimer = undefined; }
    if (networkUnsub) {
      const stop = networkUnsub;
      networkUnsub = undefined;
      stop();
    }
  }

  function resumeFromOffline(ctx: any): void {
    const curBranch = branchOf(ctx);
    const curOpen = openTasks(readPhases(curBranch));
    continuations += 1;
    injectedAfter = lastAssistant(curBranch)?.id;
    persist();
    if (mode === "plan" && plan) {
      const text = reminder(curOpen, continuations, pendingPlanState());
      showInjection(ctx, "plan", text);
      deliverContinuation(ctx, CONTINUATION_PLAN_TYPE, text);
      scheduleRecheck(plan);
      return;
    }
    if (doMessage && curOpen.length === 0) {
      const message = doMessage;
      showInjection(ctx, "do", message);
      deliverContinuation(ctx, CONTINUATION_TYPE, message, () => message);
      return;
    }
    const full = () => reminder(curOpen, continuations);
    deliverContinuation(ctx, CONTINUATION_TYPE, SILENT_CONTINUATION, full);
  }

  function pauseForOffline(ctx: any, onResume: () => void): void {
    if (networkPaused) return;
    networkPaused = true;
    silentWatch?.abort();
    silentWatch = undefined;
    clearTimeout(recheck);
    recheck = undefined;
    const pausedGeneration = generation;
    notify(ctx, "Indefinite: network offline — paused until connection returns", "warning");
    const checkOnline = () => {
      if (!networkPaused || generation !== pausedGeneration) {
        clearNetworkPause();
        return;
      }
      if (!armed() || checkHoursExpired(ctx)) {
        clearNetworkPause();
        return;
      }
      if (!isNetworkOnline()) return;
      if (networkResumeTimer) return;
      networkResumeTimer = setTimeout(() => {
        networkResumeTimer = undefined;
        if (!networkPaused || generation !== pausedGeneration) {
          clearNetworkPause();
          return;
        }
        if (!armed() || checkHoursExpired(ctx)) {
          clearNetworkPause();
          return;
        }
        if (!isNetworkOnline()) return;
        clearNetworkPause();
        notify(ctx, "Indefinite: network back online — resuming", "info");
        if (ctx?.isIdle?.() === false) return;
        onResume();
      }, networkSettleMs());
      networkResumeTimer.unref?.();
    };
    networkUnsub = subscribeNetworkOnline(checkOnline);
  }
  // Re-run the plan shortly after a turn that returned early. In `plan` mode the
  // plan is the ONLY exit, so an exit deferred to "the next turn" can be deferred
  // forever if no next turn comes. Cancellable, and a no-op outside `plan`.
  function recordExit(input: {
    source: "agent_end" | "plan_recheck" | "session_stop";
    event: any;
    ctx: any;
    branch?: Entry[];
    modeBefore: Mode;
    modeAfter?: Mode;
    continuationsBefore: number;
    continuationsAfter?: number;
    decision?: string;
    outcome?: "continued" | "deferred" | "exit";
  }): void {
    try {
      const { modeBefore, continuationsBefore } = input;
      const branch = input.branch ?? branchOf(input.ctx);
      const assistant = lastAssistant(branch) as any;
      const text = responseText(assistant?.message?.content ?? assistant?.content ?? assistant?.message);
      const shape = responseShape(text, assistant);
      const modeAfter = input.modeAfter ?? mode;
      const continuationsAfter = input.continuationsAfter ?? continuations;
      const stopReason = input.event?.stopReason ?? assistant?.message?.stopReason;
      const pendingMessages = Boolean(input.event?.pendingMessageCount || input.event?.pendingMessages);
      const jobs = normalizedJobContext(input.event, input.ctx, ...branch);
      const sessionId = input.ctx?.sessionId
        ?? input.ctx?.session?.id
        ?? input.ctx?.sessionManager?.sessionId
        ?? input.ctx?.sessionManager?.getSessionId?.();
      const tool = toolContext(branch);
      const explicitDecision = input.decision ? normalizeExitDecision(input.decision) : undefined;
      const inferredDecision = stopReason === "aborted" && input.event?.willContinue !== true
        ? "interrupt"
        : modeAfter === "off" && modeBefore === "plan"
          ? "plan_complete"
          : modeAfter === "off"
              ? "disarmed"
              : pendingMessages
                ? "pending_messages"
                : input.event?.willContinue
                  ? "will_continue"
                  : shape.startsWith("tool")
                    ? "retry_tool_shaped_response"
                    : stopReason === "error"
                      ? "retry_error"
                      : "retry_terminal_response";
      const outcome = input.outcome
        ?? (modeAfter === "off" ? "exit" : input.event?.willContinue || pendingMessages ? "deferred" : "continued");
      appendExitLog({
        schema: 1,
        timestamp: new Date().toISOString(),
        source: input.source,
        mode: modeBefore,
        outcome,
        decision: explicitDecision ?? inferredDecision,
        ...(stopReason ? { stopReason } : {}),
        ...(boundedValue(input.event?.reason, 240) ? { reason: boundedValue(input.event?.reason, 240) } : {}),
        continuationsBefore,
        continuationsAfter,
        willContinue: Boolean(input.event?.willContinue),
        pendingMessages,
        ...(boundedValue(cwd(input.ctx), 500) ? { cwd: boundedValue(cwd(input.ctx), 500) } : {}),
        ...(boundedValue(sessionId, 200) ? { sessionId: boundedValue(sessionId, 200) } : {}),
        ...(assistant ? {
          assistant: {
            ...(boundedValue(assistant.id, 160) ? { id: boundedValue(assistant.id, 160) } : {}),
            ...(boundedValue(assistant.type, 80) ? { type: boundedValue(assistant.type, 80) } : {}),
            responseShape: shape,
            ...(boundedValue(text, 600) ? { contentPreview: boundedValue(text, 600) } : {}),
          },
        } : {}),
        ...(tool ? { tool } : {}),
        ...(jobs.length > 0 ? { jobs } : {}),
      });
    } catch {}
  }

  function scheduleRecheck(next: Plan): void {
    if (recheck !== undefined || recheckActive === generation) return;
    const scheduledGeneration = generation;
    const scheduledCtx = recheckCtx;
    recheck = setTimeout(() => {
      recheck = undefined;
      if (mode !== "plan" || plan !== next || generation !== scheduledGeneration) return;
      void (async () => {
        recheckActive = scheduledGeneration;
        const outcomes = await evaluateAll(next, cwd(scheduledCtx));
        if (recheckActive === scheduledGeneration) recheckActive = undefined;
        if (mode !== "plan" || plan !== next || generation !== scheduledGeneration) return;
        planReport = renderPlan(outcomes);
        if (outcomes.every((o) => o.ok)) {
          recordExit({
            source: "plan_recheck",
            event: { stopReason: "stop", willContinue: false },
            ctx: scheduledCtx,
            modeBefore: "plan",
            modeAfter: "off",
            continuationsBefore: continuations,
            continuationsAfter: continuations,
            decision: "plan_complete",
            outcome: "exit",
          });
          disarm(
            scheduledCtx,
            `completion plan met (${outcomes.length}/${outcomes.length})`,
            "info",
          );
        } else {
          // A deferred job can finish after the first poll without another turn.
          // Keep one serial timer alive until completion or an operator stop.
          scheduleRecheck(next);
        }
      })();
    }, recheckMs());
    recheck.unref?.();
  }

  // True for every mode but `off`; `ask` is refused in all of them.
  const armed = (): boolean => mode !== "off";

  function persist(): void {
    try {
      const store: Stored = {
        mode, continuations, scopeOn, roots, noQuestions,
        ...(plan ? { plan } : {}),
        ...(hoursUntil ? { hoursUntil } : {}),
        ...(doMessage ? { doMessage } : {}),
        ...(thenQueue.length ? { thenQueue: [...thenQueue], thenMessage: thenQueue[0] } : {}),
      };
      pi.appendEntry(CUSTOM_TYPE, store);
    } catch {}
  }

  function disarm(ctx: any, reason: string, level: "info" | "warning" = "info"): void {
    if (mode === "off") return;
    generation += 1;
    const was = mode;
    mode = "off";
    continuations = 0;
    injectedAfter = undefined;
    clearTimeout(recheck);
    recheck = undefined;
    recheckCtx = null;
    planReport = undefined;
    // A silent continuation waiting for an answer must not escalate into a reminder for a
    // run the operator just stopped.
    silentWatch?.abort();
    silentWatch = undefined;
    clearNetworkPause();
    // The hours timer is part of the same arming; disarm ends it.
    if (hoursTimer) { clearTimeout(hoursTimer); hoursTimer = undefined; }
    hoursUntil = undefined;
    doMessage = undefined;
    // A user stop (or any other disarm) breaks a pending chain too.
    pendingNotifications.clear();
    clearThen();
    // The plan is dropped too, so a later `/indef` is plain `on` and a
    // later `/indef plan` starts from a clean slate.
    plan = null;
    // Why it went off, so `/indef status` can still answer minutes later: an interrupt and a
    // finished plan read the same otherwise, and both read as a plain `off`.
    lastStop = { reason, at: new Date().toISOString(), was };
    persist();
    notify(ctx, `Indefinite mode off (was ${was}) — ${reason}`, level);
  }

  function arm(ctx: any, next: Mode, quiet = false, nextDoMessage?: string, skipPersist = false): void {
    generation += 1;
    clearTimeout(recheck);
    recheck = undefined;
    recheckCtx = ctx;
    planReport = undefined;
    if (next !== "plan") plan = null;
    mode = next;
    continuations = 0;
    injectedAfter = undefined;
    // Re-arming supersedes any continuation still waiting to escalate.
    silentWatch?.abort();
    silentWatch = undefined;
    clearNetworkPause();
    // A new arming has no deadline; an old timer must not disarm it later.
    if (hoursTimer) { clearTimeout(hoursTimer); hoursTimer = undefined; }
    hoursUntil = undefined;
    if (nextDoMessage !== undefined) doMessage = nextDoMessage;
    else if (!quiet) doMessage = undefined;
    if (!skipPersist) persist();
    if (quiet) return;
    notify(
      ctx,
      next === "plan"
        ? `Indefinite mode on (plan) — runs until all ${plan?.checks.length ?? 0} condition(s) pass`
        : "Indefinite mode on — runs until you switch it off",
    );
  }

  // The fallback-turn plan state, shared by `agent_end` and error rules.
  function pendingPlanState(): string | undefined {
    if (mode !== "plan" || !plan) return undefined;
    return planReport
      ? `Last verified check results (verification continues):\n${planReport}`
      : `Plan verification pending:\n${plan.checks.map((check) => `- ${check.desc || check.id || check.cmd}`).join("\n")}`;
  }

  // Check wall-clock expiry synchronously on hooks too: on macOS, libuv timers pause while the
  // computer sleeps, so waking past `hoursUntil` must disarm immediately instead of continuing.
  function checkHoursExpired(ctx: any): boolean {
    if (!hoursUntil) return false;
    if (new Date(hoursUntil).getTime() - Date.now() > 0) return false;
    if (hoursTimer) { clearTimeout(hoursTimer); hoursTimer = undefined; }
    hoursUntil = undefined;
    if (mode !== "off") disarm(ctx, "timer expired");
    return true;
  }

  // `/indef hours` may arm for far longer than one `setTimeout` can hold, and macOS sleep pauses
  // monotonic timers — capping each chunk to 60s ensures wake-from-sleep catches expiry promptly.
  function armHoursTimer(ctx: any): void {
    if (hoursTimer) { clearTimeout(hoursTimer); hoursTimer = undefined; }
    if (!hoursUntil) return;
    const remaining = new Date(hoursUntil).getTime() - Date.now();
    if (remaining <= 0) {
      hoursTimer = setTimeout(() => {
        hoursTimer = undefined;
        hoursUntil = undefined;
        if (mode !== "off") disarm(ctx, "timer expired");
      }, 0);
      hoursTimer?.unref?.();
      return;
    }
    const delay = Math.min(remaining, 60_000);
    hoursTimer = setTimeout(() => {
      hoursTimer = undefined;
      if (!hoursUntil) return;
      if (new Date(hoursUntil).getTime() - Date.now() <= 0) {
        hoursUntil = undefined;
        if (mode !== "off") disarm(ctx, "timer expired");
      } else {
        armHoursTimer(ctx);
      }
    }, delay);
    hoursTimer?.unref?.();
  }

  // Sends a continuation and, for a silent one, starts the watch that turns it into the
  // reminder if the model says nothing back.
  //
  // `display: false` on purpose: a continuation is the delivery omp itself uses for `.`.
  // What the operator must see is the escalation, so that is the only one drawn.
  function deliverContinuation(
    ctx: ContinuationCtx,
    customType: string,
    content: string,
    fallback?: () => string,
  ): void {
    pi.sendMessage({ customType, content, display: false, attribution: "agent" },
      { deliverAs: "nextTurn", triggerTurn: true });
    if (!fallback) return;
    armEscalation(ctx, customType, fallback);
  }

  // The watch itself, for a continuation this extension did not send: the `session_stop`
  // block hands its text to omp, which delivers it as a hidden agent-authored message and
  // starts the turn. Same grace, same stand-down, same reminder - one implementation, so
  // the two ways of continuing cannot disagree about when silence becomes an escalation.
  function armEscalation(ctx: ContinuationCtx, customType: string, fallback: () => string): void {
    silentWatch?.abort();
    const controller = new AbortController();
    silentWatch = controller;
    const armedGeneration = generation;
    const graceMs = silentGraceMs();
    const pollMs = silentPollMs();
    void (async () => {
      let awakeMs = 0;
      const sleepThreshold = Math.max(5_000, pollMs * 5);
      while (!controller.signal.aborted && awakeMs < graceMs) {
        const tickBegan = Date.now();
        const { promise, resolve } = Promise.withResolvers<void>();
        const timer = setTimeout(resolve, pollMs);
        timer.unref?.();
        controller.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        await promise;
        const wallDelta = Math.max(0, Date.now() - tickBegan);
        // If a single poll tick jumped far past `pollMs`, the machine slept; count only one
        // awake poll interval instead of firing a spurious full reminder on wake.
        awakeMs += wallDelta > sleepThreshold ? pollMs : wallDelta;
        // Anything the model did ends the watch - it answered, so there is nothing to
        // escalate to. `awaitingAction` is the same test the loop uses: our continuation
        // is still the newest thing on the branch, or nothing has been added since the
        // turn it was injected after.
        if (controller.signal.aborted || generation !== armedGeneration || !armed()) return;
        if (!awaitingAction(branchOf(ctx), injectedAfter)) return;
      }
      if (controller.signal.aborted || generation !== armedGeneration || !armed()) return;
      if (!awaitingAction(branchOf(ctx), injectedAfter)) return;
      // A turn that is still running is not silence. When it ends, agent_end queues the
      // next continuation itself, which aborts this watch - so standing down here costs
      // nothing and keeps a reminder from being queued behind live work.
      if (ctx.isIdle?.() === false) return;
      notify(ctx, `Indefinite: no answer to the silent continuation in ${graceMs / 1000}s`
        + " — sending the full reminder", "warning");
      pi.sendMessage({ customType, content: fallback(), display: true, attribution: "agent" },
        { deliverAs: "nextTurn", triggerTurn: true });
    })();
  }

  call("registerFlag", FLAG, {
    type: "boolean",
    default: false,
    description: "Indefinite mode: keep going until you switch it off",
  });

  function restoreSession(ctx: any): void {
    if (ctx?.agent?.kind === "sub") return;
    thisWindow = selfSession(ctx);
    pendingNotifications.clear();
    generation += 1;
    injectedAfter = undefined;
    resetThenDelivery();
    planReport = undefined;
    silentWatch?.abort();
    silentWatch = undefined;
    clearNetworkPause();
    clearTimeout(recheck);
    recheck = undefined;
    recheckCtx = ctx;
    if (hoursTimer) { clearTimeout(hoursTimer); hoursTimer = undefined; }
    let stored: Stored | undefined;
    try {
      for (const entry of ctx.sessionManager.getBranch() as Entry[]) {
        if (entry.type === "custom" && entry.customType === CUSTOM_TYPE) {
          stored = entry.data as Stored;
        }
      }
    } catch {}
    roots = Array.isArray(stored?.roots) && stored.roots.length > 0
      ? normalizeRoots(stored.roots, cwd(ctx))
      : defaultRoots(cwd(ctx));
    scopeOn = stored?.scopeOn === true;
    noQuestions = stored?.noQuestions === true;
    // A stored plan is restored, never re-read from disk: the checks must be
    // the ones that were accepted at arming time, not whatever a file says now.
    const storedPlan = stored?.plan;
    const restoredPlan = storedPlan ? parsePlan(JSON.stringify(storedPlan), cwd(ctx)) : null;
    plan = restoredPlan && !("error" in restoredPlan) ? restoredPlan : null;
    // `armed` is the legacy field; `mode` wins when both are present.
    const restored: Mode = stored?.mode === "off" ? "off" : stored?.mode === "plan" ? "plan" : stored?.mode === "on" ? "on" : stored?.armed === true ? "on" : "off";
    hoursUntil = typeof stored?.hoursUntil === "string" && !Number.isNaN(new Date(stored.hoursUntil).getTime())
      ? stored.hoursUntil
      : undefined;
    doMessage = typeof stored?.doMessage === "string" && stored.doMessage.trim() ? stored.doMessage : undefined;
    // `then` is independent of armed status: it survives a stored `mode: "off"`.
    // A queue written by this build wins; the single message from an older build is
    // still read so a pending chain is not lost on upgrade.
    const rawQueue: unknown = stored?.thenQueue;
    thenQueue = Array.isArray(rawQueue)
      ? rawQueue.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
      : typeof stored?.thenMessage === "string" && stored.thenMessage.trim()
        ? [stored.thenMessage]
        : [];
    if (envDisabled()) {
      // Headless one-shot resume: stay disarmed for this process without persisting
      // mode="off", so the interactive session keeps its saved state.
      // Orthogonal scopes (`scopeOn`, `noQuestions`) remain restored above.
      mode = "off";
      continuations = 0;
      hoursUntil = undefined;
      doMessage = undefined;
      thenQueue = [];
      resetThenDelivery();
      return;
    }
    if (restored === "plan" && !plan) {
      // Plan mode without a plan cannot evaluate an exit condition, so it would
      // never be able to exit. Fall back rather than loop forever.
      mode = "off";
      continuations = 0;
      doMessage = undefined;
      notify(ctx, "Indefinite: stored plan mode had no usable plan — mode is off", "warning");
      return;
    }
    if (restored !== "off") {
      mode = restored;
      // A restored session starts a fresh diagnostic continuation count.
      continuations = 0;
      if (plan && restored === "plan") scheduleRecheck(plan);
      if (hoursUntil) armHoursTimer(ctx);
      persist();
    } else if (call("getFlag", FLAG) === true) {
      arm(ctx, "on", true);
    } else {
      mode = "off";
      continuations = 0;
      hoursUntil = undefined;
      doMessage = undefined;
    }
  }

  // A `then` chain fires only on a turn that really finished with an answer. The host's
  // stop reasons are stop | length | toolUse | error | aborted: only `stop` is a complete
  // answer — `length` is truncated output and `toolUse` is not a stop at all. Anything
  // else, including queued work, breaks the chain and drops the delayed message.
  type ThenCtx = {
    hasPendingMessages?: () => boolean;
    getAsyncJobSnapshot?: () => { running?: unknown[] } | null | undefined;
  };
  function thenStopClean(
    event: unknown,
    ctx: ThenCtx | null | undefined,
    branch: Entry[],
    stopReason?: string,
  ): boolean {
    const fields = event !== null && typeof event === "object" ? event : undefined;
    const reason = stopReason
      ?? (fields && "stopReason" in fields && typeof fields.stopReason === "string" ? fields.stopReason : undefined)
      ?? lastAssistant(branch)?.message?.stopReason;
    if (reason !== "stop") return false;
    if (fields && "willContinue" in fields && fields.willContinue === true) return false;
    if (typeof ctx?.hasPendingMessages === "function" && ctx.hasPendingMessages()) return false;
    try {
      const jobs = ctx?.getAsyncJobSnapshot?.();
      if (jobs?.running?.length) return false;
    } catch {}
    return !networkPaused && isNetworkOnline();
  }

  // Drain before awaiting I/O: session_stop and agent_end can observe the same turn.
  // Unlike `then`, a remote notification never consumes a local continuation.
  function flushNotifications(event: unknown, ctx: ExtensionContext, branch: Entry[]): Promise<void> | undefined {
    if (!thenStopClean(event, ctx, branch)) {
      pendingNotifications.clear();
      notify(ctx, "Indefinite notify: cancelled — the turn did not stop cleanly", "warning");
      return;
    }
    let last: Promise<void> | undefined;
    for (const id of pendingNotifications) last = sendWakeup(ctx, id);
    pendingNotifications.clear();
    return last;
  }

  function resetThenDelivery(): void {
    thenDeliveredFor = undefined;
    thenDeliveredBranchId = undefined;
  }

  function clearThen(): void {
    if (thenQueue.length === 0 && thenDeliveredFor === undefined && thenDeliveredBranchId === undefined) return;
    thenQueue = [];
    resetThenDelivery();
    persist();
  }

  // One head per finished turn. If a head was already delivered for this assistant turn,
  // both hooks stand down entirely — not just from `then`, but from the indefinite
  // continuation too — or one stop would launch two next turns.
  function thenOwnsStop(branch: Entry[], eventId?: string): boolean {
    if (thenDeliveredFor === undefined && thenDeliveredBranchId === undefined) return false;
    if (eventId !== undefined) return eventId === thenDeliveredFor;
    const branchId = lastAssistant(branch)?.id;
    return branchId !== undefined && (branchId === thenDeliveredFor || branchId === thenDeliveredBranchId);
  }

  function takeThen(branch: Entry[], eventId?: string): string | undefined {
    if (thenOwnsStop(branch, eventId)) return undefined;
    const message = thenQueue.shift();
    if (message === undefined) return undefined;
    persist();
    return message;
  }

  function thenDelivered(branch: Entry[], eventId?: string): void {
    thenDeliveredBranchId = lastAssistant(branch)?.id;
    thenDeliveredFor = eventId ?? thenDeliveredBranchId;
  }

  call("on", "session_start", (_event: any, ctx: any) => {
    restoreSession(ctx);
  });

  call("on", "session_switch", (_event: any, ctx: any) => {
    restoreSession(ctx);
  });

  call("on", "session_shutdown", (_event: any, ctx: any) => {
    if (ctx?.agent?.kind === "sub") return;
    generation += 1;
    pendingNotifications.clear();
    resetThenDelivery();
    silentWatch?.abort();
    silentWatch = undefined;
    clearNetworkPause();
    clearTimeout(recheck);
    recheck = undefined;
    recheckCtx = null;
    if (hoursTimer) { clearTimeout(hoursTimer); hoursTimer = undefined; }
  });

  // `ps` and then `lsof` are two subprocesses, and the completion popup asks for the open
  // sessions on every keystroke, so one scan is reused for a few seconds and keystrokes that
  // overlap share the scan already in flight rather than each starting their own. A command
  // (`/indef remind`) asks for what is open through `liveSessions` directly and wants it fresh.
  const LIVE_TTL_MS = 5_000;
  let liveCache: RememberedSession[] = [];
  let liveAt = 0;
  let liveScan: Promise<RememberedSession[]> | null = null;
  const openSessions = (): Promise<RememberedSession[]> => {
    if (!liveScan && Date.now() - liveAt >= LIVE_TTL_MS) {
      liveScan = liveSessions(pi.exec, thisWindow).then(
        (found) => { liveCache = found; liveAt = Date.now(); liveScan = null; return found; },
        () => { liveScan = null; return liveCache; },
      );
    }
    return liveScan ?? Promise.resolve(liveCache);
  };

  // Kept as a value rather than registered inline: `/remember` and `/forget` below are this
  // same handler with a different argument, and one implementation is the whole point - a
  // shortcut that can drift from the command it stands for is a second thing to keep in step.
  const indefCommand: NonNullable<Parameters<ExtensionAPI["registerCommand"]>[1]> = {
    description:
      "Indefinite mode: never stop, inside an approved path scope " +
      "(bare = arm, again = stop | status | plan <json|path> | plan status | plan off | " +
      "scope on|off|status|<paths...> | no-questions [on|off|status] | hours <N> | do <message> | " +
      "then <message> | notify <session_id> | remember [id|all] | remind [id|all] | forget [id|all])",
    async getArgumentCompletions(arg) {
      // Two tokens at most: the verb, then what it acts on. A trailing space leaves an
      // empty second token, which is why the split preserves trailing space.
      const tokens = arg.trimStart().split(/\s+/);
      const prefix = (tokens[tokens.length - 1] ?? "").toLowerCase();
      const verb = tokens[0]?.toLowerCase() ?? "";
      if (tokens.length > 1 && verb !== "") {
        const grammar = subVerbCompletions(verb, tokens, { on: scopeOn, roots, plan: mode === "plan", noQuestions });
        if (grammar) return grammar;
        if (verb === "notify") {
          if (tokens.length !== 2) return null;
          // The cached scan is a suggestion only; delivery always uses a fresh roster.
          const ids = (await openSessions())
            .filter((session) => SAFE_SESSION_ID.test(session.id) && session.id.toLowerCase().startsWith(prefix))
            .map((session) => ({ label: session.id, value: `notify ${session.id}`, description: describeSession(session) }));
          return ids.length ? ids : null;
        }
        if (verb !== "remember" && verb !== "forget" && verb !== "remind") return null;
        // Every `value` below is a whole argument, not the token that was picked. omp asks the
        // command for the text after its own name, keeps that text as the popup's prefix, and
        // writes the value over all of it - so `remember ` plus `all` is `remember all` (a
        // value of `all` alone left `/indef all` in the box), `remind <id> a` plus an id is
        // `remind <id> <id>`, and the ids already named survive while the one being typed is
        // replaced.
        //
        // An id that is already named is not offered again, for the same reason `all` is not:
        // `remind <id> <pre>` offering `<id>` again is an invitation to open one session twice.
        const already = new Set(tokens.slice(0, -1).map((token) => token.toLowerCase()));
        const stored = readRemembered();
        // `remember` may also name a session that is running but not remembered yet, which is
        // the usual case: the list to come back to is built out of what is open. `forget` and
        // `remind` act on the remembered list alone - a session they do not have cannot be
        // given back or reopened - so only `remember` pays for the scan.
        const entries: { session: RememberedSession; open: boolean }[] = [];
        for (const session of verb === "remember" ? await openSessions() : []) entries.push({ session, open: true });
        for (const session of stored) {
          const entry = entries.find((other) => other.session.id === session.id);
          // The stored copy of a session that is also open keeps its place and its own title.
          if (entry) entry.session = session;
          else entries.push({ session, open: false });
        }
        const remembered = new Set(stored.map((session) => session.id));
        const ids = entries
          .filter((entry) => !already.has(entry.session.id.toLowerCase()))
          .filter((entry) => entry.session.id.toLowerCase().startsWith(prefix))
          .map((entry) => ({
            label: entry.session.id,
            value: [...tokens.slice(0, -1), entry.session.id].join(" "),
            // Only `remember` lists both kinds at once, so only there is it worth saying which
            // is which: an id the operator cannot recognise is the whole reason to look here.
            description: verb === "remember"
              ? [describeSession(entry.session),
                 entry.open ? "open now" : "",
                 remembered.has(entry.session.id) ? "remembered" : ""]
                  .filter((part) => part !== "").join(" · ")
              : describeSession(entry.session),
          }));
        // `all` is the whole word or it is not offered: once anything is typed after
        // remember/forget/remind, the only thing that can follow is a session id, and leaving
        // "all" there invites exactly the overwrite the operator is trying to avoid. What it
        // means is the verb's own: `remember all` is every session running now, the other two
        // are the whole remembered list.
        if (prefix === "") {
          return [{
            label: "all",
            value: [...tokens.slice(0, -1), "all"].join(" "),
            description: verb === "remember" ? "every session open right now"
              : verb === "forget" ? "every remembered session"
              : "the whole remembered list",
          }, ...ids];
        }
        return ids.length > 0 ? ids : null;
      }
      // Only verbs here. The bare command arms or stops depending on state, which is not
      // something a popup entry can say before it knows which it is, and an entry whose value
      // is empty - the only way to write `/indef` rather than a verb - reads as a suggestion
      // that goes nowhere. Type `/indef` on its own to run it.
      const options = [
        { label: "status", value: "status", description: "Report the current state" },
        {
          label: "do",
          value: "do",
          description: "Arm and, when stuck with no open TODO/plan, continue with this message: do <text>",
        },
        {
          label: "then",
          value: "then",
          description: "Queue a message to push after each clean stop: then <text>",
        },
        {
          label: "plan",
          value: "plan",
          description: "Arm with a completion plan (JSON or a file path) — the plan is the only exit",
        },
        {
          label: "hours",
          value: "hours",
          description: "Arm for N hours, then stop automatically: hours <number>",
        },
        {
          label: "scope",
          value: "scope",
          description: "Path scope subcommand: scope on | off | status | <paths...>",
        },
        {
          label: "no-questions",
          value: "no-questions",
          description: "Block ask/propose and force autonomous decisions regardless of /indef mode: no-questions [on|off|status]",
        },
        {
          label: "notify",
          value: "notify",
          description: "Wake an open session now or after this turn stops cleanly: notify <session_id>",
        },
        {
          label: "remember",
          value: "remember",
          description: "Remember this session, one session id, or all that are open now",
        },
        {
          label: "remind",
          value: "remind",
          description: "Open a terminal for every remembered session (or the ids given)",
        },
        { label: "forget", value: "forget", description: "Forget this session, one session id, or all" },
      ];
      // A verb typed in full is the whole grammar, not one item. The verb counts as
      // already typed, so every value keeps it: `scope off`, never a bare `off`.
      const grammar = subVerbCompletions(prefix, [prefix, ""], { on: scopeOn, roots, plan: mode === "plan", noQuestions });
      const matches = options.filter((o) => o.label.startsWith(prefix))
        .filter((o) => !(grammar && o.label === prefix));
      const offered = grammar ? [...grammar, ...matches] : matches;
      return offered.length > 0 ? offered : null;
    },
    handler: async (arg, ctx) => {
      const raw = arg.trim();
      // `verb`, not `mode`: `mode` is the extension's own off|on|plan state and
      // shadowing it here made the two impossible to tell apart.
      const verb = raw.split(/\s+/)[0]?.toLowerCase() ?? "";
      const rest = raw.slice(verb.length).trim();

      // --- scope subcommand ---------------------------------------------------
      if (verb === "scope") {
        const sub = rest.split(/\s+/)[0]?.toLowerCase() ?? "";
        if (sub === "off") {
          scopeOn = false;
          persist();
          notify(ctx, "Path scope off — every tool call is auto-approved (omp default is yolo)");
          return;
        }
        if (sub === "status") {
          notify(
            ctx,
            scopeOn
              ? `Path scope ON — allowed: ${roots.join(", ")}`
              : "Path scope OFF — every tool call is auto-approved (omp default is yolo)",
          );
          return;
        }
        let chosen: string[];
        if (sub === "on" || rest === "") {
          // The one and only prompt in this extension: ask for the roots at the
          // moment the scope is enabled. Nothing prompts after that.
          const current = roots.join(", ");
          const answer = await new Promise<string | undefined>((resolve) => {
            try {
              if (typeof (ctx as any)?.ui?.input !== "function") return resolve(undefined);
              (ctx as any).ui
                .input(
                  `Path scope: comma-separated roots to allow\n` +
                    `anything outside them is blocked (no approval prompt, the model is told why)`,
                  current,
                )
                .then((v: string) => resolve(v))
                .catch(() => resolve(undefined));
            } catch {
              resolve(undefined);
            }
          });
          // No UI, or cancelled: keep the current roots rather than guessing.
          const parts = (answer ?? "").split(",").map((s) => s.trim()).filter(Boolean);
          chosen = parts.length > 0 ? normalizeRoots(parts, cwd(ctx)) : roots;
        } else {
          chosen = normalizeRoots(rest.split(/[\s,]+/).filter(Boolean), cwd(ctx));
          if (chosen.length === 0) {
            notify(ctx, "No paths given — scope left unchanged", "warning");
            return;
          }
        }
        scopeOn = true;
        roots = chosen;
        persist();
        notify(ctx, `Path scope ON — allowed: ${roots.join(", ")}`);
        return;
      }

      // --- no-questions subcommand --------------------------------------------
      // Orthogonal to `/indef` armed status (just like `scope`): prevents the model
      // from calling `ask`/`propose` or waiting on user questions even when `/indef` is off.
      if (verb === "no-questions") {
        const sub = rest.toLowerCase();
        if (sub === "status") {
          notify(
            ctx,
            noQuestions
              ? "No-questions mode ON — blocking ask/propose and directing autonomous decisions (independent of /indef)"
              : "No-questions mode OFF — the model may ask questions (unless /indef itself is armed)",
          );
          return;
        }
        if (sub === "" || sub === "on" || sub === "off") {
          noQuestions = sub === "" ? !noQuestions : sub === "on";
          persist();
          notify(
            ctx,
            noQuestions
              ? "No-questions mode ON — blocking ask/propose and directing autonomous decisions (independent of /indef)"
              : "No-questions mode OFF — the model may ask questions again",
          );
          return;
        }
        notify(ctx, `Unknown argument "${rest}" — use /indef no-questions [on|off|status]`, "warning");
        return;
      }

      // --- hours subcommand ---------------------------------------------------
      // `/indef hours N` arms the normal indefinite mode with a deadline: it behaves exactly
      // like a bare `/indef` for continuations, and disarms itself after N hours.
      if (verb === "hours") {
        const token = rest.trim();
        if (token === "" || token.toLowerCase() === "status") {
          if (hoursUntil) {
            notify(ctx, `Indefinite timer: ${span(new Date(hoursUntil).getTime() - Date.now())} left (until ${new Date(hoursUntil).toISOString()})`);
            return;
          }
          notify(ctx, "Indefinite timer: off — use /indef hours <hours>, e.g. /indef hours 2.5", "warning");
          return;
        }
        const hours = /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(token) ? Number(token) : NaN;
        if (!Number.isFinite(hours) || hours <= 0) {
          notify(ctx, `Unknown argument "${rest}" — use /indef hours <hours>, e.g. /indef hours 2.5`, "warning");
          return;
        }
        const until = new Date(Date.now() + hours * 3_600_000);
        arm(ctx, "on", true, undefined, true);
        hoursUntil = until.toISOString();
        armHoursTimer(ctx);
        persist();
        notify(ctx, `Indefinite mode on for ${hours} ${hours === 1 ? "hour" : "hours"} — auto-disables at ${until.toISOString()}`);
        return;
      }

      if (verb === "notify") {
        const id = rest.toLowerCase();
        if (!SAFE_SESSION_ID.test(id)) {
          notify(ctx, "Use /indef notify <session_id> — one session id or a unique prefix of at least 8 characters", "warning");
        } else if (ctx?.isIdle?.() !== false) {
          await sendWakeup(ctx, id);
        } else {
          pendingNotifications.add(id);
          notify(ctx, `Indefinite notify: queued ${id} for this turn's clean stop`);
        }
        return;
      }

      // --- then subcommand -----------------------------------------------------
      // `/indef then <message>` queues one message per clean stop. It does not arm
      // indefinite mode, and any other ending drops the whole queue.
      if (verb === "then") {
        const message = rest.trim();
        if (!message) {
          if (thenQueue.length) {
            notify(ctx, `Indefinite then (pending): ${thenQueue.map((m) => JSON.stringify(m)).join(" → ")}`);
          } else {
            notify(ctx, "Indefinite then: off — use /indef then <message>", "warning");
          }
          return;
        }
        thenQueue.push(message);
        persist();
        notify(ctx, `Indefinite then: queued (${thenQueue.length}) — one per clean stop — ${JSON.stringify(message)}`);
        return;
      }

      // --- do subcommand ------------------------------------------------------
      // `/indef do <message>` arms regular indef and records a message to use when the run is
      // stuck with no open TODOs and no armed plan.
      if (verb === "do") {
        const message = rest.trim();
        if (!message) {
          if (doMessage) {
            notify(ctx, `Indefinite do: ${JSON.stringify(doMessage)}`);
          } else {
            notify(ctx, "Indefinite do: off — use /indef do <message>", "warning");
          }
          return;
        }
        arm(ctx, "on", true, message);
        notify(ctx, `Indefinite mode on (do) — when stuck with no open TODOs and no plan: ${JSON.stringify(message)}`);
        return;
      }

      // --- plan subcommand ----------------------------------------------------
      // `/indef plan <json|path>` / `plan status` / `plan off`
      if (verb === "plan") {
        // `rest` already has "plan" sliced off by `raw.slice(verb.length)`, so
        // nothing is stripped here. Slicing again silently ate the leading
        // `{` of the JSON and every plan fell through to the file branch.
        const arg2 = rest.trim();
        const planVerb = arg2.split(/\s+/)[0]?.toLowerCase() ?? "";

        if (planVerb === "off") {
          if (mode !== "plan") {
            notify(ctx, "Indefinite: not in plan mode", "warning");
            return;
          }
          disarm(ctx, "stopped by /indef plan off");
          return;
        }
        if (planVerb === "status" || arg2 === "") {
          if (mode !== "plan" || !plan) {
            notify(
              ctx,
              `Indefinite plan: off — the mode is ${mode === "off" ? "off" : `on (no plan)`}. ` +
                `Set one with \`/indef plan '<json>'\`.`,
            );
            return;
          }
          notify(
            ctx,
            `Indefinite plan (${plan.checks.length} condition(s)):\n` +
              plan.checks.map((c, i) => `- ${label(c, i)} - \`${c.cmd}\``).join("\n"),
          );
          return;
        }

        const parsed = parsePlan(arg2, cwd(ctx));
        if ("error" in parsed) {
          notify(ctx, `Indefinite plan rejected — ${parsed.error}`, "warning");
          return;
        }
        // Re-arming replaces the plan. This is the operator's call, and it is
        // the only way the plan ever changes: there is no command that edits an
        // armed plan, and the model has no tool that reaches this state.
        plan = parsed;
        arm(ctx, "plan");
        const armedGeneration = generation;
        const outcomes = await evaluateAll(parsed, cwd(ctx), Date.now() + PLAN_HOOK_BUDGET_MS);
        const failing = outcomes.filter((o) => !o.ok);
        if (generation !== armedGeneration || plan !== parsed || mode !== "plan") return;
        planReport = renderPlan(outcomes);
        if (failing.length) {
          notify(
            ctx,
            `Indefinite mode on (plan) — ${parsed.checks.length - failing.length}/${parsed.checks.length} already met. ` +
              `This is the only exit; it cannot be changed afterwards.`,
          );
          scheduleRecheck(parsed);
        } else {
          disarm(ctx, `completion plan met (${parsed.checks.length}/${parsed.checks.length})`, "info");
        }
        return;
      }

      // --- remembered sessions -------------------------------------------------
      // `remember` and `forget` with no argument act on the session you are in, the way
      // `/indef status` reports it: the argument is for the other sessions.
      if (verb === "remember" || verb === "forget" || verb === "remind") {
        const stored = readRemembered();
        // Read again rather than kept from session start: the transcript a window had none of
        // a moment ago exists as soon as it writes one, and the entry should carry it.
        const here = selfSession(ctx);
        thisWindow = here;
        const currentId = here.id;

        if (verb === "remember") {
          if (rest === "") {
            if (!here.id || !SAFE_SESSION_ID.test(here.id)) {
              notify(ctx, "This session has no valid id to remember yet", "warning");
              return;
            }
            const entry = remember(here);
            notify(ctx, `Remembered this session — ${describeSession(entry)} · /indef remind opens it`);
            return;
          }
          if (rest.toLowerCase() === "all") {
            const live = await liveSessions(pi.exec, thisWindow);
            const opened = live.filter((entry) => entry.id);
            if (opened.length === 0) {
              notify(ctx, "No open omp session found to remember", "warning");
              return;
            }
            const now = new Date().toISOString();
            const entries = opened.map((entry) => ({ ...entry, rememberedAt: entry.rememberedAt ?? now }));
            updateRemembered((list) => {
              const incomingIds = new Set(entries.map((entry) => entry.id));
              return [...list.filter((s) => !incomingIds.has(s.id)), ...entries];
            });
            notify(ctx, `Remembered ${opened.length} open session(s):\n`
              + opened.map((entry) => `- ${describeSession(entry)} · ${entry.id}`).join("\n"));
            return;
          }
          const file = findSessionFile(rest);
          if (!file) {
            notify(ctx, `No session file matches "${rest}" — /indef remember takes a session id, `
              + "or `all` for every session open now", "warning");
            return;
          }
          const parsedSession = sessionFromFile(file);
          if (!SAFE_SESSION_ID.test(parsedSession.id)) {
            notify(ctx, `Session file for "${rest}" has no valid session id`, "warning");
            return;
          }
          const entry = remember(parsedSession);
          notify(ctx, `Remembered ${describeSession(entry)} · ${entry.id}`);
          return;
        }

        if (verb === "forget") {
          if (rest === "") {
            if (!currentId || !stored.some((session) => session.id === currentId)) {
              notify(ctx, "This session is not remembered", "warning");
              return;
            }
            const left = updateRemembered((list) => list.filter((session) => session.id !== currentId));
            notify(ctx, `Forgot this session · ${left.length} left`);
            return;
          }
          if (rest.toLowerCase() === "all") {
            updateRemembered(() => []);
            notify(ctx, stored.length ? `Forgot ${stored.length} remembered session(s)` : "Nothing was remembered");
            return;
          }
          const hit = matchRemembered(rest);
          if (!hit) {
            notify(ctx, `"${rest}" is not remembered`, "warning");
            return;
          }
          const left = updateRemembered((list) => list.filter((session) => session.id !== hit.id));
          notify(ctx, `Forgot ${describeSession(hit)} · ${left.length} left`);
          return;
        }

        // `remind`: one terminal per session. Never a second terminal for a session that is
        // already running — omp forks the session file when two processes resume one id, so
        // a duplicate window is not noise, it is two conversations about the same work.
        // `all` is the bare `remind` spelled out, so the ids may come after it; it is the
        // whole list either way, and an id that is not remembered is still an error.
        const asked = rest ? rest.split(/\s+/) : [];
        const every = asked.some((token) => token.toLowerCase() === "all");
        const hits = asked
          .filter((token) => token.toLowerCase() !== "all")
          .map((id) => ({ id, session: matchRemembered(id) }));
        const unknown = hits.filter((hit) => hit.session === undefined).map((hit) => hit.id);
        if (unknown.length > 0) {
          notify(ctx, `Not remembered: ${unknown.join(", ")}`, "warning");
          return;
        }
        const wanted = (every || hits.length === 0 ? stored : hits.map((hit) => hit.session))
          .filter((session) => session !== undefined);
        if (wanted.length === 0) {
          notify(ctx, "No remembered sessions — /indef remember adds the one you are in", "warning");
          return;
        }
        const live = new Set((await liveSessions(pi.exec, thisWindow)).map((entry) => entry.id));
        const opening = wanted.filter((session) => !live.has(session.id));
        if (opening.length === 0) {
          notify(ctx, `All ${wanted.length} of those are already open`);
          return;
        }
        let selfPath = fileURLToPath(import.meta.url);
        try { selfPath = realpathSync(selfPath); } catch {}
        const remindScript = join(dirname(selfPath), "remind.mjs");
        const quotedScript = /^[A-Za-z0-9_@%+=:,./-]+$/.test(remindScript)
          ? remindScript
          : `'${remindScript.replaceAll("'", `'\\''`)}'`;
        if (typeof pi.exec !== "function") {
          notify(ctx, "Cannot launch remind.mjs: host does not provide pi.exec", "warning");
          return;
        }
        const result = await pi.exec(posixShell(),
          ["-lc", `node ${quotedScript} ${opening.map((session) => session.id).join(" ")}`],
          { cwd: cwd(ctx), timeout: 60_000 });
        notify(ctx, `Reminding ${opening.length} session(s):\n`
          + opening.map((session) => `- ${describeSession(session)}`).join("\n")
          + (wanted.length - opening.length ? `\n${wanted.length - opening.length} already open, left alone` : "")
          + (result.code === 0 ? ""
            : `\nremind.mjs exited ${result.code}: ${(result.stderr || result.stdout || "").trim().slice(-200)}`),
          result.code === 0 ? "info" : "warning");
        return;
      }

      // --- continuation loop --------------------------------------------------
      const open = openTasks(readPhases(branchOf(ctx)));
      if (verb === "status") {
        if (armed()) checkHoursExpired(ctx);
        const remembered = readRemembered().length;
        notify(
          ctx,
          `Indefinite: ${mode} · ${continuations} continuation(s) · ` +
            `${open.length} open todo(s) · scope ${scopeOn ? "on" : "off"} · ` +
            `no-questions ${noQuestions ? "on" : "off"}` +
            (networkPaused ? " · paused (offline)" : "") +
            (remembered ? ` · ${remembered} remembered` : "") +
            (mode === "plan" && plan ? ` · plan ${plan.checks.length} condition(s)` : "") +
            (hoursUntil ? ` · timer ${span(new Date(hoursUntil).getTime() - Date.now())} left` : "") +
            (doMessage ? ` · do ${JSON.stringify(doMessage)}` : "") +
            (pendingNotifications.size ? ` · notify ${[...pendingNotifications].join(", ")} pending` : "") +
            (thenQueue.length ? ` · then ${thenQueue.length} queued (next ${JSON.stringify(thenQueue[0])})` : "") +
            (mode === "off" && lastStop ? ` · last off: ${lastStop.reason} at ${lastStop.at.slice(0, 19).replace("T", " ")}` : ""),
        );
        return;
      }
      if (verb !== "") {
        notify(
          ctx,
          `Unknown argument "${arg}" — a bare /indef arms (and stops an armed run); then: status, `
          + "plan <json>, scope <on|off|status|paths>, no-questions [on|off|status], hours <N>, do <message>, "
          + "then <message>, notify <session_id>, remember [id|all], remind [id|all], forget [id|all]",
          "warning",
        );
        return;
      }
      if (armed()) {
        disarm(ctx, `stopped by /indef (was ${mode})`);
        return;
      }
      arm(ctx, "on");
      if (open.length === 0) {
        notify(ctx, "Indefinite mode on. No open todos yet — you can track work with `todo`.");
      }
    },
  };

  call("registerCommand", "indef", indefCommand);

  // The two ends of the remembered list, in one word each: `/remember` keeps everything open
  // right now and `/forget` lets all of it go. Registered straight after `/indef`, which is
  // all the list's order can ask for — omp sorts the command popup by how often a command has
  // been used and only falls back to the order it was registered in, so what this buys is
  // that `/rem` and `/forg` each reach both the shortcut and the verb behind it. An argument
  // still goes on, so `/remember <id>` and `/forget <id>` name one session instead of
  // quietly taking the whole list.
  for (const [name, verb, what] of [
    ["remember", "remember", "Remember every omp session open right now"],
    ["forget", "forget", "Forget every remembered session"],
  ] as const) {
    call("registerCommand", name, {
      description: `${what} — short for \`/indef ${verb} all\``,
      handler: async (arg: string, ctx: any) => {
        const rest = arg.trim();
        await indefCommand.handler!(rest ? `${verb} ${rest}` : `${verb} all`, ctx);
      },
    });
  }

  // When `/indef no-questions` is on, instruct the model upfront before every turn
  // to decide autonomously without asking questions, even when `/indef` itself is off.
  call("on", "before_agent_start", (event: any) => {
    // A new agent turn owns its own stop: the head delivered for the previous turn must
    // not suppress that turn's `then` or indefinite continuation.
    resetThenDelivery();
    if (!noQuestions) return;
    const sp = event?.systemPrompt;
    if (Array.isArray(sp)) {
      if (sp.some((part) => typeof part === "string" && part.includes("<no-questions-mode>"))) return;
      return { systemPrompt: [...sp, NO_QUESTIONS_SYSTEM_NOTE] };
    }
    if (typeof sp === "string") {
      if (sp.includes("<no-questions-mode>")) return;
      return { systemPrompt: `${sp}\n\n${NO_QUESTIONS_SYSTEM_NOTE}` };
    }
    return {
      message: {
        customType: NO_QUESTIONS_TYPE,
        content: NO_QUESTIONS_SYSTEM_NOTE,
        display: false,
        attribution: "agent",
      },
    };
  });

  // One handler for both concerns, because omp stops at the first block a
  // handler returns: `ask`/`propose` while armed or in no-questions mode, and anything outside the scope.
  call("on", "tool_call", async (event: any, ctx: any) => {
    const name = event.toolName;
    const input: Record<string, unknown> = event.input ?? {};

    if ((armed() || noQuestions) && (name === "ask" || name === "propose")) {
      return {
        block: true,
        reason:
          mode === "plan"
            ? "Indefinite mode is running on a completion plan: the plan is the only exit, "
              + "and it cannot be changed or negotiated. "
              + "Make the call yourself and keep implementing. If something needs fixing, "
              + "fix it as part of the same work instead of asking about it."
            : armed()
              ? "Indefinite mode: asking is not allowed. "
                + "Make the call yourself and keep implementing. If something needs fixing, "
                + "fix it as part of the same work instead of asking about it."
              : "No-questions mode is on: do not ask the user or propose options for confirmation. "
                + "Decide yourself and carry out the best action directly. If something needs fixing "
                + "or a choice must be made, resolve it autonomously without user involvement.",
      };
    }

    if (!scopeOn) return;

    // Text inspection cannot confine executable code, delegation, or refactors.
    if (["bash", "eval", "debug", "task", "lsp"].includes(name)) {
      return { block: true, reason: `Blocked by path scope: ${name} can access paths not named in its arguments. Use path-based tools or /indef scope off.` };
    }
    if (PATH_TOOLS.has(name) || name === "find") {
      let targets: unknown[] = [input.path ?? input.filePath ?? input.file ?? cwd(ctx)];
      if (name === "ast_edit") targets = Array.isArray(input.paths) ? input.paths : [];
      if (name === "edit") {
        const patch = input.input ?? input.patch;
        if (typeof patch === "string") {
          targets = [...patch.matchAll(/^\[([^\r\n]+)#[0-9a-fA-F]{4}\][ \t]*$/gm)].map((m) => m[1]);
          targets.push(...[...patch.matchAll(/^MV (.+)$/gm)].map((m) => unquote(m[1].trim())));
          targets.push(...[...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => m[1].trim()));
        } else if (typeof input.path === "string") {
          targets = [input.path];
          if (Array.isArray(input.edits)) {
            for (const edit of input.edits) {
              if (edit && typeof edit === "object" && "rename" in edit) targets.push(edit.rename);
            }
          }
        } else {
          return { block: true, reason: "Blocked by path scope: edit must provide inspectable target paths." };
        }
      }
      if (targets.length === 0) {
        return { block: true, reason: "Blocked by path scope: no inspectable target paths." };
      }
      for (const target of targets) {
        if (typeof target !== "string") return { block: true, reason: "Blocked by path scope: invalid target path." };
        for (const part of target.split(";")) {
          if (!part || /^[a-z][a-z0-9+.-]*:\/\//i.test(part)) {
            return { block: true, reason: "Blocked by path scope: target must be an explicit local filesystem path." };
          }
          if (/^[@:'"`]/.test(part) || part !== part.trim()) {
            return { block: true, reason: "Blocked by path scope: path aliases and quoted paths must be replaced with explicit local paths." };
          }
          if (["glob", "grep", "find", "ast_edit"].includes(name) &&
              /[,\s]/.test(part) && !existsSync(nodePath.resolve(cwd(ctx), part))) {
            return { block: true, reason: "Blocked by path scope: ambiguous comma or whitespace path lists are not inspectable." };
          }
          const literal = nodePath.resolve(cwd(ctx), part.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
          const path = name === "write" || name === "edit" || existsSync(literal)
            ? part
            : part.replace(/:\d+(?:[-+,]\d*)?(?::raw)?$|:raw$|:img$/, "");
          const wildcard = path.search(/[*?[]/);
          if (wildcard >= 0 && (path.split("/").includes("..") || /[{}\\]/.test(path))) {
            return { block: true, reason: "Blocked by path scope: wildcard traversal or expansion is not inspectable." };
          }
          const prefix = wildcard < 0 ? path : path.slice(0, path.lastIndexOf("/", wildcard) + 1);
          if (!prefix || !inside(prefix, roots, cwd(ctx))) {
            return { block: true, reason: outsideReason("the path", part, roots) };
          }
          if (["read", "glob", "grep", "find", "ast_edit"].includes(name)) {
            const why = treeViolation(canonicalPath(prefix, cwd(ctx)), roots);
            if (why) return { block: true, reason: `Blocked by path scope: ${why}.` };
          }
        }
      }
      return;
    }
    if (!["todo", "wait", "ask", "propose", "web_search"].includes(name)) {
      return { block: true, reason: `Blocked by path scope: ${name} has no validated path contract.` };
    }
  });

  // This hook is awaited before the host declares a terminal settle. Returning
  // block owns the next turn synchronously and bypasses the host's capped
  // advisory continuations; async agent_end alone is too late for print mode.
  call("on", "session_stop", async (event: any, ctx: any) => {
    if (ctx?.agent?.kind === "sub") return;
    if (envDisabled()) return;
    if (armed() && checkHoursExpired(ctx)) { clearThen(); return; }
    const branchBefore = branchOf(ctx);
    const stopReason = (event as any)?.stopReason ?? lastAssistant(branchBefore)?.message?.stopReason;
    const stopMessageId = eventAssistantId(event);
    if (pendingNotifications.size) {
      const stopGeneration = generation;
      await flushNotifications(event, ctx, branchBefore);
      if (generation !== stopGeneration) return;
    }
    // The head was already delivered by agent_end for this same turn: stand down from
    // everything, or one stop would launch both the `then` message and a continuation.
    if (thenOwnsStop(branchBefore, stopMessageId)) return;

    // `/indef then <message>` owns this stop exactly once. Each clean terminal stop pushes
    // the head through omp's own next-turn channel (the same one `/indef do` uses); the
    // rest wait for their own clean stops. Any error, interruption or other queued work
    // breaks the chain and drops the whole queue.
    if (thenQueue.length > 0) {
      if (!thenStopClean(event, ctx, branchBefore, stopReason)) { clearThen(); return; }
      const then = takeThen(branchBefore, stopMessageId);
      if (then !== undefined) {
        showInjection(ctx, "then", then);
        thenDelivered(branchBefore, stopMessageId);
        return { decision: "block" as const, reason: then };
      }
    }

    if (!armed()) return;

    const modeBefore = mode;
    const continuationsBefore = continuations;
    const evaluatedGeneration = generation;
    if ((event as any)?.willContinue !== true && stopReason === "aborted") {
      disarm(ctx, "the run was interrupted", "warning");
      recordExit({
        source: "session_stop", event, ctx, branch: branchBefore, modeBefore, continuationsBefore,
        decision: "interrupt", outcome: "exit",
      });
      return;
    }
    if (networkPaused || !isNetworkOnline()) {
      if (!networkPaused) {
        pauseForOffline(ctx, () => resumeFromOffline(ctx));
      }
      recordExit({
        source: "session_stop", event, ctx, branch: branchBefore, modeBefore, continuationsBefore,
        decision: "network_offline_pause", outcome: "deferred",
      });
      return;
    }
    let planState: string | undefined;
    if (mode === "plan" && plan) {
      const evaluatedPlan = plan;
      const outcomes = await evaluateAll(evaluatedPlan, cwd(ctx), Date.now() + PLAN_HOOK_BUDGET_MS);
      if (generation !== evaluatedGeneration || mode !== "plan" || plan !== evaluatedPlan) return;
      planReport = renderPlan(outcomes);
      if (outcomes.every((o) => o.ok)) {
        disarm(ctx, `completion plan met (${outcomes.length}/${outcomes.length})`, "info");
        recordExit({
          source: "session_stop", event, ctx, modeBefore, continuationsBefore,
          decision: "plan_complete", outcome: "exit",
        });
        return;
      }
      planState = planReport;
      scheduleRecheck(evaluatedPlan);
    }
    const branch = branchOf(ctx);
    const open = openTasks(readPhases(branch));
    continuations += 1;
    injectedAfter = lastAssistant(branch)?.id;
    persist();
    recordExit({
      source: "session_stop", event, ctx, modeBefore, continuationsBefore,
      decision: "block_terminal_stop", outcome: "continued",
    });
    // `reason` is the continuation: omp queues it as a hidden, agent-authored message and
    // starts the turn - byte for byte the delivery "." gets, which is why nothing is drawn
    // on screen for it. Handing back the reminder here instead sent the model its ~5000
    // chars on every stop, and the silent continuation below (SILENT_CONTINUATION) never
    // reached anything: this return is synchronous, so it won the race every time. A
    // completion plan keeps the reminder - its own recheck loop is the exit, and there is
    // no silence to measure before it.
    const full = () => reminder(open, continuations, planState);
    if (planState) {
      const text = full();
      showInjection(ctx, "plan", text);
      return { decision: "block" as const, reason: text };
    }
    if (doMessage && open.length === 0) {
      const message = doMessage;
      showInjection(ctx, "do", message);
      armEscalation(ctx, CONTINUATION_TYPE, () => message);
      return { decision: "block" as const, reason: message };
    }
    armEscalation(ctx, CONTINUATION_TYPE, full);
    return { decision: "block" as const, reason: SILENT_CONTINUATION };
  });

  call("on", "agent_end", async (event: any, ctx: any) => {
    if (ctx?.agent?.kind === "sub") return;
    const wasArmed = armed();
    const modeBefore = mode;
    const continuationsBefore = continuations;
    const eventGeneration = generation;
    const branchAtEnd = branchOf(ctx);
    let exitDecision: string | undefined;
    try {
      await (async () => {

    if (envDisabled()) return;
    // Timer expiry is a disarm, and disarm drops a pending chain — the same order as
    // session_stop, so a message cannot be delivered past the deadline on this path.
    if (armed() && checkHoursExpired(ctx)) {
      exitDecision = "timer_expired";
      return;
    }
    // Print-mode sessions can skip `session_stop`; this is the same one-per-clean-stop
    // delivery on the same clean-stop test, so either hook consumes one head per turn.
    const messageId = eventAssistantId(event);
    if (pendingNotifications.size) {
      await flushNotifications(event, ctx, branchAtEnd);
      if (generation !== eventGeneration) return;
    }
    if (thenOwnsStop(branchAtEnd, messageId)) return;
    if (thenQueue.length > 0) {
      if (thenStopClean(event, ctx, branchAtEnd)) {
        const then = takeThen(branchAtEnd, messageId);
        if (then !== undefined) {
          showInjection(ctx, "then", then);
          deliverContinuation(ctx, THEN_TYPE, then);
          thenDelivered(branchAtEnd, messageId);
        }
      } else {
        clearThen();
      }
      return;
    }
    if (!armed()) return;
    // The host marks internal TTSR abort/retry as willContinue. It is not a
    // user interruption and must not disarm the mode.
    if (event.willContinue !== true && lastAssistant(branchAtEnd)?.message?.stopReason === "aborted") {
      disarm(ctx, "the run was interrupted", "warning");
      exitDecision = "interrupt";
      return;
    }

    // In plan mode the plan is the exit, so a guard that would merely defer the
    // next turn must not also defer the exit. `willContinue`, a pending user
    // message and running async jobs all mean "another turn is coming" - which
    // is usually true, but not on the one turn where the work finished and no
    // further turn ever arrives. Measured: with an async job in flight the plan
    // was met, every `agent_end` returned here, and the mode sat in `plan`
    // forever with nothing left to wake it.
    //
    // So: remember that a check is owed, and let `scheduleRecheck` settle it.
    // In `on` mode this is a no-op, because `on` has no automatic exit at all.
    const deferIfPlanned = (): boolean => {
      if (mode !== "plan" || !plan) return false;
      scheduleRecheck(plan);
      return true;
    };

    // omp already scheduled a continuation of its own — nothing to add.
    if ((event as any).willContinue === true) {
      deferIfPlanned();
      return;
    }
    // The user has typed something; their turn wins.
    if (typeof ctx.hasPendingMessages === "function" && ctx.hasPendingMessages()) {
      deferIfPlanned();
      return;
    }
    if (networkPaused || !isNetworkOnline()) {
      if (!networkPaused) {
        pauseForOffline(ctx, () => resumeFromOffline(ctx));
      }
      exitDecision = "network_offline_pause";
      return;
    }

    let jobs: { running?: unknown[] } | undefined | null;
    try {
      jobs = ctx.getAsyncJobSnapshot?.();
    } catch {}
    if (jobs?.running?.length) {
      // async jobs will re-wake the loop
      deferIfPlanned();
      return;
    }

    const branch = branchAtEnd;
    const assistant = lastAssistant(branch);
    // Read here, not in the command handler: `open` was previously declared
    // inside `registerCommand`'s handler and used down here, which is a
    // different closure. Every `agent_end` therefore threw
    // "ReferenceError: open is not defined" at the sendMessage call, so the
    // continuation was never delivered and /indef silently did nothing.
    const open = openTasks(readPhases(branch));


    // Reserving the fallback next turn must be synchronous. Print mode may
    // dispose the session as soon as agent_end returns; awaiting a shell check
    // first loses ownership on terminal paths that skip session_stop.
    const queueContinuation = (planState?: string): void => {
      continuations += 1;
      injectedAfter = assistant?.id;
      persist();
      const customType = planState ? CONTINUATION_PLAN_TYPE : CONTINUATION_TYPE;
      const full = () => reminder(open, continuations, planState);
      // Silent unless a plan is driving: the reminder is the fallback, not the default.
      if (planState) {
        const text = full();
        showInjection(ctx, "plan", text);
        deliverContinuation(ctx, customType, text);
        return;
      }
      // `/indef do <message>`: when the run is stuck with no open TODOs and no armed plan,
      // continue with the operator-supplied message.
      if (doMessage && open.length === 0) {
        const message = doMessage;
        showInjection(ctx, "do", message);
        deliverContinuation(ctx, CONTINUATION_TYPE, message, () => message);
        return;
      }
      deliverContinuation(ctx, customType, SILENT_CONTINUATION, full);
    };
    if (mode === "plan" && plan) {
      const evaluatedPlan = plan;
      const evaluatedGeneration = generation;
      if (!(assistant?.id !== undefined && assistant.id === injectedAfter) && !awaitingAction(branch)) {
        queueContinuation(pendingPlanState());
      }
      const outcomes = await evaluateAll(evaluatedPlan, cwd(ctx), Date.now() + PLAN_HOOK_BUDGET_MS);
      if (generation !== evaluatedGeneration || mode !== "plan" || plan !== evaluatedPlan) return;
      planReport = renderPlan(outcomes);
      if (outcomes.every((o) => o.ok)) {
        disarm(ctx, `completion plan met (${outcomes.length}/${outcomes.length})`, "info");
        exitDecision = "plan_complete";
      } else {
        scheduleRecheck(evaluatedPlan);
      }
      return;
    }

    // Completion is NOT checked here, on purpose. Stopping when the todo list
    // empties was the original rule and it was wrong in practice: the served
    // model marks items complete while still having work left, so the mode
    // switched itself off mid-run. (The 2026-10-01 run died at 01:42:54 with
    // todos still open precisely because nothing was driving the loop any more.)
    // Armed means armed until an operator stop or interruption; there is no
    // continuation-count limit in either mode.

    // Same assistant turn, already injected into.
    if (assistant?.id !== undefined && assistant.id === injectedAfter) return;
    if (awaitingAction(branch)) return;


    queueContinuation();
      })();
    } finally {
      if (wasArmed && (generation === eventGeneration || exitDecision !== undefined)) {
        recordExit({
          source: "agent_end",
          event,
          ctx,
          branch: branchAtEnd,
          modeBefore,
          modeAfter: mode,
          continuationsBefore,
          continuationsAfter: continuations,
          ...(exitDecision ? { decision: exitDecision } : {}),
        });
      }
    }
  });
}
