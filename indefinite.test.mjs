// Offline tests for /indef extension and remind.mjs launcher.
//
//   node --experimental-strip-types --test indefinite.test.mjs
//
// Nothing here touches the network, real terminals, or real ~/.omp state. `pi.exec` is
// stubbed and filesystem state lives inside per-test temporary HOME directories.
// `PI_INDEFINITE_FAST=1` collapses wait/grace timers so suites finish in milliseconds.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

sandbox();
const { default: indefinite } = await import("./indefinite.ts");

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "indef-test-"));
  mkdirSync(join(dir, ".omp/agent/indefinite"), { recursive: true });
  process.env.HOME = dir;
  process.env.PI_INDEFINITE_EXIT_LOG = join(dir, "exits.jsonl");
  delete process.env.PI_INDEFINITE_DIR;
  delete process.env.PI_INDEFINITE_SESSIONS;
  delete process.env.PI_INDEFINITE_REMEMBERED;
  delete process.env.OMP_DAEMON_TCP;
  delete process.env.XDG_STATE_HOME;
  process.env.OMP_DAEMON_DIR = join(dir, ".omp/run/daemon");
  process.env.PI_INDEFINITE_FAST = "1";
  return dir;
}

function writeSession(home, project, id, cwd, title) {
  const dir = join(home, ".omp/agent/sessions", project);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `2026-10-16T07-12-11-990Z_${id}.jsonl`);
  writeFileSync(file, [
    JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-10-16T07:12:11.990Z" }),
    JSON.stringify({ type: "title", v: 1, title }),
    JSON.stringify({ type: "message", id: "m1", parentId: null,
      message: { role: "assistant", content: [{ type: "text", text: "x".repeat(20_000) }] } }),
    "",
  ].join("\n"));
  return file;
}

const PROJECT = dirname(fileURLToPath(import.meta.url));
const ONE = "01aaaaaa-1111-2222-3333-444444444444";
const TWO = "01bbbbbb-1111-2222-3333-555555555555";
const SELF = "01dddddd-1111-2222-3333-777777777777";

function host({ sessionId = SELF, ps = "", lsof = "", lsofCode, branch: initialBranch } = {}) {
  const handlers = new Map();
  const commands = new Map();
  const notices = [];
  const runs = [];
  const deliveries = [];
  const branch = initialBranch ?? [];
  const pi = {
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: (name, spec) => commands.set(name, spec),
    registerFlag: () => {},
    getFlag: () => undefined,
    setLabel: () => {},
    logger: { info: () => {} },
    appendEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
    sendMessage: (message, options) => {
      deliveries.push({ message, options });
      branch.push({ type: "custom", customType: message.customType, data: message.content, display: message.display });
    },
    exec: async (_shell, args) => {
      const command = args[1] ?? "";
      runs.push(command);
      if (command.startsWith("ps -Ao") || command.startsWith("ps -ax")) return { code: ps ? 0 : 1, stdout: ps, stderr: "" };
      if (command.startsWith("lsof -Fpn")) return { code: lsofCode ?? (lsof ? 0 : 1), stdout: lsof, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const ctx = {
    cwd: process.cwd(),
    sessionManager: { getBranch: () => branch, getSessionId: () => sessionId },
    ui: { notify: (message, level) => notices.push({ message, level }) },
    isIdle: () => true,
    hasPendingMessages: () => false,
  };
  const session = {
    pi, ctx, notices, runs, deliveries, handlers, commands,
    async start() {
      await handlers.get("session_start")({}, ctx);
    },
    async run(arg) {
      return commands.get("indef").handler(arg, ctx);
    },
    async remember(arg = "") {
      return commands.get("remember").handler(arg, ctx);
    },
    async forget(arg = "") {
      return commands.get("forget").handler(arg, ctx);
    },
    async completions(arg) {
      return (await commands.get("indef").getArgumentCompletions(arg)) ?? [];
    },
    remembered() {
      try {
        const parsed = JSON.parse(readFileSync(join(process.env.HOME, ".omp/agent/indefinite/remembered.json"), "utf8"));
        return Array.isArray(parsed) ? parsed : parsed.sessions ?? [];
      } catch {
        return [];
      }
    },
  };
  indefinite(pi);
  return session;
}

test("remember takes the session you are in, once, and forget gives it back", async () => {
  const home = sandbox();
  writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "Fix the bridge");
  const session = host({ sessionId: ONE });
  await session.start();

  await session.run("remember");
  await session.run("remember");
  const stored = session.remembered();
  assert.equal(stored.length, 1, "the same session twice is one entry");
  // From the session file, not from the context: the file is what `/indef remind` will
  // resume, and a folder the operator cannot recognise is not worth remembering.
  assert.equal(stored[0].cwd, "/Users/me/Projects/a");
  assert.equal(stored[0].title, "Fix the bridge");

  await session.run("forget");
  assert.deepEqual(session.remembered(), []);
  assert.ok(session.notices.at(-1).message.startsWith("Forgot this session"));
});

test("remember <id> takes a session by id or by prefix, and forget all empties the list", async () => {
  const home = sandbox();
  writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  writeSession(home, "-Projects-b", TWO, "/Users/me/Projects/b", "Two");
  const session = host({ sessionId: "some-other-session" });
  await session.start();

  await session.run(`remember ${ONE}`);
  assert.equal(session.remembered().length, 1);
  // A prefix is what omp itself resumes by, and a uuid typed by hand is where typos are.
  await session.run(`remember ${TWO.slice(0, 8)}`);
  assert.deepEqual(session.remembered().map((s) => s.id), [ONE, TWO]);

  await session.run(`forget ${ONE.slice(0, 8)}`);
  assert.deepEqual(session.remembered().map((s) => s.id), [TWO]);
  await session.run("forget all");
  assert.deepEqual(session.remembered(), []);
});

test("an id that matches no session says so instead of storing something", async () => {
  const home = sandbox();
  writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  const session = host();
  await session.start();

  await session.run("remember 01999999");
  assert.deepEqual(session.remembered(), []);
  assert.ok(session.notices.at(-1).message.includes("No session file matches"));

  await session.run(`remember ${ONE}`);
  await session.run("forget 01999999");
  assert.equal(session.remembered().length, 1, "a bad forget must not empty the list");
  assert.ok(session.notices.at(-1).message.includes("is not remembered"));
});

test("remember all takes every session omp has open, read from the processes", async () => {
  const home = sandbox();
  const one = writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  const two = writeSession(home, "-Projects-b", TWO, "/Users/me/Projects/b", "Two");
  // The workers omp spawns run under the same binary and hold no session file, so they are
  // not sessions; the extension filters them out before it asks lsof anything.
  const ps = [
    "  111 /opt/homebrew/bin/omp --resume x",
    "  222 omp",
    "  333 omp __omp_worker_mnemopi_embed",
    "  444 /bin/zsh -c omp",
  ].join("\n");
  const lsof = `p111\nn${one}\np222\nn${two}\np333\nn/tmp/unrelated.jsonl\np444\n`;
  const session = host({ sessionId: ONE, ps, lsof });
  await session.start();

  await session.run("remember all");
  const stored = session.remembered();
  assert.deepEqual(stored.map((s) => s.id).sort(), [ONE, TWO]);
  assert.deepEqual(stored.map((s) => s.cwd).sort(), ["/Users/me/Projects/a", "/Users/me/Projects/b"]);
});

test("remember all with no open session says so rather than storing an empty list", async () => {
  sandbox();
  // No process holds a session and the host's own session has no id to name: the one state in
  // which nothing at all is open, as opposed to a window that has merely written nothing.
  const session = host({ sessionId: "", ps: "", lsof: "" });
  await session.start();

  await session.run("remember all");
  assert.ok(session.notices.at(-1).message.includes("No open omp session"));
});

test("a window that is idle holds only its session lease, and is still open", async () => {
  const home = sandbox();
  const one = writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  // An idle OMP session closes its transcript after a turn ends, while its owner
  // lease is held for the whole life of the window. A scan of transcripts alone reported
  // only the sessions that were running a turn at that moment.
  const lease = join(home, ".omp/run/session-owners", `${ONE}.lock`);
  const session = host({ sessionId: ONE, ps: "  111 omp", lsof: `p111\nn${lease}\n` });
  await session.start();

  await session.run("remember all");
  const stored = session.remembered();
  assert.deepEqual(stored.map((s) => s.id), [ONE]);
  assert.equal(stored[0].cwd, "/Users/me/Projects/a");
  assert.equal(stored[0].title, "One");
});

test("a subagent's transcript and lease are not another open window", async () => {
  const home = sandbox();
  const one = writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  const child = "01cccccc-1111-2222-3333-666666666666";
  const childLease = join(home, ".omp/run/session-owners", `${child}.lock`);
  // A subagent writes `<session>/<name>.jsonl` under the parent session and claims its own
  // id. Neither the nested transcript nor a lease with no session file behind it is a
  // window the operator can be reminded of.
  const nested = join(home, ".omp/agent/sessions/-Projects-a",
    "2026-10-16T07-12-11-990Z_01aaaaaa-1111-2222-3333-444444444444", "Child.jsonl");
  mkdirSync(dirname(nested), { recursive: true });
  writeFileSync(nested, `${JSON.stringify({ type: "session", id: child, cwd: "/Users/me/Projects/a" })}\n`);
  const session = host({
    sessionId: ONE,
    ps: "  111 omp",
    lsof: `p111\nn${one}\np111\nn${nested}\np111\nn${childLease}\n`,
  });
  await session.start();

  await session.run("remember all");
  assert.deepEqual(session.remembered().map((s) => s.id), [ONE],
    "a nested transcript or a subagent lease was remembered as a window");
});

test("lsof's nonzero exit keeps the sessions it did find", async () => {
  const home = sandbox();
  const one = writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  // A pid that exits between `ps` and `lsof` makes lsof exit 1, and it still names every
  // other process it saw. Throwing that output away emptied the list.
  const session = host({ sessionId: ONE, ps: "  111 omp", lsof: `p111\nn${one}\n`, lsofCode: 1 });
  await session.start();

  await session.run("remember all");
  assert.deepEqual(session.remembered().map((s) => s.id), [ONE]);
});

// A window that has written nothing holds no transcript and no lease, so `ps` and `lsof` see
// the process and nothing that names its session: the id lives in that process alone. Its own
// commands are therefore the only ones that can name it - and they must, or `/remember` in a
// freshly restarted window stored every window but the one the operator was looking at, and
// `remind` then opened a second window for it.
test("remember all takes the window it runs in, which has written nothing yet", async () => {
  sandbox();
  const session = host({ sessionId: ONE, ps: "  111 omp", lsof: "p111\n" });
  await session.start();

  await session.run("remember all");
  const stored = session.remembered();
  assert.deepEqual(stored.map((s) => s.id), [ONE]);
  assert.equal(stored[0].cwd, process.cwd(), "the folder is the one the command runs in");
  assert.ok(session.notices.at(-1).message.includes("Remembered 1 open session"),
    session.notices.at(-1).message);
});

test("the popup offers the window it runs in before that window has written anything", async () => {
  sandbox();
  const session = host({ sessionId: ONE, ps: "", lsof: "" });
  await session.start();

  // Straight from session start, before any command has refreshed it: the popup gets no
  // context of its own, so this is the value captured when the session began.
  const offered = await session.completions("remember ");
  assert.deepEqual(offered.map((o) => o.label), ["all", ONE]);
  assert.ok(offered[1].description.endsWith("open now"), offered[1].description);
});

test("remind does not open a second window for the session it runs in", async () => {
  sandbox();
  const session = host({ sessionId: ONE, ps: "", lsof: "" });
  await session.start();
  await session.run("remember");

  await session.run("remind");
  assert.deepEqual(session.runs.filter((run) => run.includes("remind.mjs")), [],
    "the launcher was given a session that is this very window");
  assert.ok(session.notices.at(-1).message.includes("already open"), session.notices.at(-1).message);
});

test("/remember is /indef remember all, and an argument still names one session", async () => {
  const home = sandbox();
  const one = writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  const two = writeSession(home, "-Projects-b", TWO, "/Users/me/Projects/b", "Two");
  const session = host({ sessionId: ONE, ps: "  111 omp\n  222 omp",
    lsof: `p111\nn${one}\np222\nn${two}\n` });
  await session.start();

  await session.remember();
  assert.deepEqual(session.remembered().map((s) => s.id).sort(), [ONE, TWO]);
  assert.ok(session.notices.at(-1).message.includes("Remembered 2 open session(s)"));

  // An argument is passed on rather than dropped: `/remember` must not quietly mean "every
  // open session" while the operator is looking at one id in the box. Remembering a session
  // that is already in refreshes it, so the list is the same two ids.
  await session.remember(ONE);
  assert.deepEqual(session.remembered().map((s) => s.id).sort(), [ONE, TWO]);
});

test("a session open in two processes is remembered once", async () => {
  const home = sandbox();
  const one = writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  const two = writeSession(home, "-Projects-b", TWO, "/Users/me/Projects/b", "Two");
  // `omp --resume <id>` in a second window holds the same session file open for writing, so
  // two pids name one session.
  const session = host({ sessionId: ONE, ps: "  111 omp\n  222 omp\n  333 omp",
    lsof: `p111\nn${one}\np222\nn${one}\np333\nn${two}\n` });
  await session.start();

  await session.run("remember all");
  assert.deepEqual(session.remembered().map((s) => s.id).sort(), [ONE, TWO]);
  const said = session.notices.at(-1).message;
  assert.equal(said.split("\n").length, 3, `one line per session, not per process:\n${said}`);
});

test("the list is written under a lock, so two processes cannot lose each other's entry", async () => {
  const home = sandbox();
  writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  const list = join(home, ".omp/agent/indefinite/remembered.json");
  const lock = `${list}.lock`;

  // A process that died mid-write leaves its lock behind; a wait for it would hang the
  // operator's command for as long as the wait lasts, so an old one is taken over.
  writeFileSync(lock, "");
  const stale = Date.now() / 1000 - 60;
  utimesSync(lock, stale, stale);
  const session = host();
  await session.start();
  const startedAt = Date.now();
  await session.run(`remember ${ONE}`);
  assert.ok(Date.now() - startedAt < 1_000, "an abandoned lock must be taken over, not waited out");
  assert.deepEqual(session.remembered().map((s) => s.id), [ONE]);

  // A lock held by another process that is still working is waited for instead - the write lands
  // after the holder is done, not on the list it read before the holder's own write.
  mkdirSync(join(home, ".omp/agent/indefinite"), { recursive: true });
  writeFileSync(list, JSON.stringify({ sessions: [
    { id: TWO, cwd: "/Users/me/Projects/b", title: "Two" },
  ] }, null, 2));
  writeFileSync(lock, "");
  const holder = spawn(process.execPath, [
    "-e",
    `setTimeout(() => { require("node:fs").rmSync(${JSON.stringify(lock)}, { force: true }); }, 250);`,
  ], { stdio: "ignore" });
  const waited = Date.now();
  await session.run(`remember ${ONE}`);
  holder.kill();
  rmSync(lock, { force: true });
  const elapsed = Date.now() - waited;
  assert.ok(elapsed >= 200 && elapsed < 2_000, `expected lock wait (~250ms), got ${elapsed}ms`);
  assert.deepEqual(session.remembered().map((s) => s.id).sort(), [ONE, TWO],
    "the entry the holder wrote is still there afterwards");
  assert.ok(!existsSync(lock), "the lock is released, or the next write waits for nothing");
});

test("completions offer remembered ids, and `all` only where it is the whole word", async () => {
  const home = sandbox();
  writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  writeSession(home, "-Projects-b", TWO, "/Users/me/Projects/b", "Two");
  const session = host({ sessionId: ONE });
  await session.start();
  await session.run(`remember ${ONE}`);
  await session.run(`remember ${TWO}`);

  // The second token is the ids themselves, described by what they are. What a completion
  // writes into the input line is the whole argument, because omp replaces everything after
  // the command name with the value - a bare `all` left `/indef all` in the box.
  // `remind` offers `all` on top, for the bare `remind` spelled out, and the ids follow.
  assert.deepEqual((await session.completions("remind ")).map((o) => o.value),
    ["remind all", `remind ${ONE}`, `remind ${TWO}`]);
  assert.deepEqual((await session.completions("remind ")).slice(1).map((o) => o.label), [ONE, TWO]);
  assert.equal((await session.completions("remind "))[1].description, "a — One");
  assert.deepEqual((await session.completions("remember "))[0].value, "remember all");
  assert.deepEqual((await session.completions("forget "))[0].value, "forget all");

  // Ids named before the one being typed stay: `remind <id> a` completes to two ids, and
  // the partial is what gets replaced. The id already named is not offered a second time -
  // that is how one session ends up with two windows.
  assert.deepEqual((await session.completions(`remind ${ONE} 0`)).map((o) => o.value), [`remind ${ONE} ${TWO}`]);

  // Once anything is typed, `all` must not be sitting there as the alternative that
  // overwrites the id being typed - not even when the letters so far could belong to it.
  assert.deepEqual((await session.completions(`forget ${ONE.slice(0, 4)}`)).map((o) => o.value), [`forget ${ONE}`]);
  assert.deepEqual(await session.completions("forget a"), [], "a partial id must not offer `all`");
  assert.deepEqual(await session.completions("remind zzz"), []);
  // The verbs themselves are still offered while nothing is typed, and a value is still the
  // token there: nothing precedes it to keep.
  assert.ok((await session.completions("rem")).some((o) => o.value === "remind"));
  // A verb typed in full becomes its own grammar (see the test below). `plan`'s bare form
  // is `status`, so it is not listed twice.
  assert.deepEqual((await session.completions("plan")).map((o) => o.value),
    ["plan status", "plan off"]);

  // `on`/`off` are gone, and bare-command entry is not offered.
  const verbs = await session.completions(" ");
  assert.ok(verbs.every((o) => o.value !== ""), "nothing in the popup routes to no argument");
  assert.ok(verbs.every((o) => o.value !== "on" && o.value !== "off"), "on/off are not verbs any more");
});

test("the /indef completion popup lists status, do, then, plan, hours first", async () => {
  sandbox();
  const session = host({ sessionId: SELF });
  await session.start();
  assert.deepEqual((await session.completions(" ")).map((o) => o.label), [
    "status", "do", "then", "plan", "hours", "scope", "no-questions", "notify", "remember", "remind", "forget",
  ]);
});

test("`remember` offers the sessions that are open right now, and says which kind each is", async () => {
  const home = sandbox();
  const open = writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  writeSession(home, "-Projects-b", TWO, "/Users/me/Projects/b", "Two");
  // ONE runs in another window; TWO is remembered and not running; SELF is this window, which
  // has written nothing, so the scan cannot name it and only the context can.
  const session = host({ sessionId: SELF, ps: "  111 omp", lsof: `p111\nn${open}\n` });
  await session.start();
  await session.run(`remember ${TWO}`);

  const offered = await session.completions("remember ");
  assert.deepEqual(offered.map((o) => o.label), ["all", SELF, ONE, TWO]);
  assert.equal(offered[0].description, "every session open right now",
    "`remember all` is the open sessions, not the remembered ones");
  assert.ok(offered[1].description.endsWith("open now"), offered[1].description);
  assert.equal(offered[2].description, "a — One · open now");
  assert.equal(offered[3].description, "b — Two · remembered");
  assert.deepEqual(offered[2].value, `remember ${ONE}`);

  // A typed prefix narrows the open ones too, which is the case the scan is for: an id nobody
  // has remembered yet cannot be named from a list of remembered ids.
  assert.deepEqual((await session.completions(`remember ${ONE.slice(0, 4)}`)).map((o) => o.label), [ONE]);

  // `forget` and `remind` cannot act on a session they do not have, so they never list one
  // that is merely running - and never pay for the scan that finds them.
  const before = session.runs.length;
  assert.deepEqual((await session.completions("forget ")).map((o) => o.label), ["all", TWO]);
  assert.deepEqual((await session.completions("remind ")).map((o) => o.label), ["all", TWO]);
  assert.equal(session.runs.length, before, "no session scan behind `forget `/`remind `");

  // A session that is open and remembered is one entry, not two, and says both.
  await session.run(`remember ${ONE}`);
  const both = await session.completions("remember ");
  assert.deepEqual(both.map((o) => o.label), ["all", SELF, ONE, TWO]);
  assert.equal(both[2].description, "a — One · open now · remembered");
});

test("remind opens a terminal per session and leaves one that is already open alone", async () => {
  const home = sandbox();
  writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  writeSession(home, "-Projects-b", TWO, "/Users/me/Projects/b", "Two");
  const lease = join(home, ".omp/run/session-owners", `${TWO}.lock`);
  mkdirSync(dirname(lease), { recursive: true });
  writeFileSync(lease, "");
  const session = host({ sessionId: SELF, ps: "  222 omp", lsof: `p222\nn${lease}\n` });
  await session.start();
  await session.run(`remember ${ONE}`);
  await session.run(`remember ${TWO}`);

  await session.run("remind");
  const remindRuns = session.runs.filter((r) => r.includes("remind.mjs"));
  assert.equal(remindRuns.length, 1);
  assert.match(remindRuns[0], new RegExp(`node .*/remind\\.mjs ${ONE}$`));
  const said = session.notices.at(-1).message;
  assert.ok(said.includes("Reminding 1 session(s)"), said);
  assert.ok(said.includes("1 already open, left alone"), said);

  const before = session.runs.length;
  await session.run("remind 01999999");
  assert.equal(session.runs.length, before, "an unknown id still ran the launcher");
  assert.ok(session.notices.at(-1).message.includes("Not remembered: 01999999"));
});

test("remind with nothing remembered names the command that adds one", async () => {
  sandbox();
  const session = host();
  await session.start();

  await session.run("remind");
  assert.deepEqual(session.runs, []);
  assert.ok(session.notices.at(-1).message.includes("/indef remember"));
});

test("`remind all` is the bare `remind`, ids and all", async () => {
  const home = sandbox();
  const one = writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  const two = writeSession(home, "-Projects-b", TWO, "/Users/me/Projects/b", "Two");
  // Nothing is open in another window, so the whole list is what the launcher is given.
  const session = host({ ps: "  222 omp", lsof: "p222\n" });
  await session.start();
  await session.run(`remember ${ONE}`);
  await session.run(`remember ${TWO}`);

  // Only the launcher's own command lines, not the lsof that enumerates what is open.
  const launched = () => session.runs.filter((run) => run.includes("remind.mjs"));
  await session.run("remind all");
  assert.equal(launched().length, 1); assert.match(launched()[0], new RegExp(`node .*/remind\\.mjs ${ONE} ${TWO}$`));
  assert.ok(session.notices.at(-1).message.includes("Reminding 2 session(s)"));

  // `all` names the list rather than an id, so an id after it is still checked - a mistyped
  // one is an error, not something silently dropped.
  await session.run("remind all 01999999");
  assert.ok(session.notices.at(-1).message.includes("Not remembered: 01999999"));
  assert.deepEqual(launched().length, 1, "nothing was launched for an unknown id");
});

test("`/forget` is `/indef forget all`, and its argument still names one session", async () => {
  const home = sandbox();
  writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  writeSession(home, "-Projects-b", TWO, "/Users/me/Projects/b", "Two");
  const session = host({ sessionId: ONE });
  await session.start();
  await session.run(`remember ${ONE}`);
  await session.run(`remember ${TWO}`);

  await session.forget(ONE);
  assert.deepEqual(session.remembered().map((s) => s.id), [TWO]);

  await session.forget();
  assert.deepEqual(session.remembered(), []);
  assert.ok(session.notices.at(-1).message.includes("Forgot 1 remembered session"));
});

test("a bare `/indef` arms and stops, and on/off are no longer verbs", async () => {
  const home = sandbox();
  writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  // Not the default armed host: this is about what a bare `/indef` does, so it has to start
  // from a stopped run.
  const session = host({ armed: false, sessionId: ONE });
  await session.start();

  await session.run("");
  await session.run("status");
  assert.ok(session.notices.at(-1).message.includes("Indefinite: on"), session.notices.at(-1).message);
  await session.run("");
  await session.run("status");
  assert.ok(session.notices.at(-1).message.includes("Indefinite: off"), session.notices.at(-1).message);

  // Both spellings are gone, so neither arms nor stops anything.
  for (const arg of ["on", "off", "toggle"]) {
    await session.run(arg);
    assert.ok(session.notices.at(-1).message.includes(`Unknown argument "${arg}"`),
      session.notices.at(-1).message);
  }
  await session.run("status");
  assert.ok(session.notices.at(-1).message.includes("Indefinite: off"), session.notices.at(-1).message);
});

test("the launcher is what `omp remind` runs, and it opens one window per entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "indef-remind-"));
  const apps = join(dir, "apps");
  mkdirSync(join(apps, "Ghostty.app"), { recursive: true });
  const list = join(dir, "remembered.json");
  const run = join(dir, "run");
  writeFileSync(list, JSON.stringify({ sessions: [
    { id: ONE, cwd: "/Users/me/Projects/a", file: "", title: "One", since: "" },
    { id: TWO, cwd: "/Users/me/Projects/b", file: "", title: "Two", since: "" },
  ] }));
  const launch = (...args) => spawnSync("node", [join(PROJECT, "remind.mjs"), ...args], {
    encoding: "utf8",
    env: { ...process.env, PI_INDEFINITE_REMEMBERED: list, PI_INDEFINITE_OMP_BIN: "/bin/omp",
      PI_INDEFINITE_TERMINAL: "ghostty", PI_INDEFINITE_TERMINAL_SEARCH: apps,
      PI_INDEFINITE_OPEN_SESSIONS: "", SHELL: "/bin/zsh" },
  });
  const shown = (...lines) => lines.join("\n") + "\n";

  // One window per session, each running a script of its own - not a new instance of the
  // terminal app, which is what put an icon in the dock for every window that was opened.
  const all = launch("--dry-run");
  assert.equal(all.status, 0, all.stderr);
  assert.equal(all.stdout, shown(
    `window  ${join(run, `${ONE}.command`)}`,
    "        #!/bin/zsh -l",
    `        # ${ONE} — opened by /indef remind`,
    `        printf '%s\\n' '$ /bin/omp --cwd /Users/me/Projects/a --resume ${ONE}'`,
    `        /bin/omp --cwd /Users/me/Projects/a --resume ${ONE}`,
    "        exec /bin/zsh -l -i",
    `window  ${join(run, `${TWO}.command`)}`,
    "        #!/bin/zsh -l",
    `        # ${TWO} — opened by /indef remind`,
    `        printf '%s\\n' '$ /bin/omp --cwd /Users/me/Projects/b --resume ${TWO}'`,
    `        /bin/omp --cwd /Users/me/Projects/b --resume ${TWO}`,
    "        exec /bin/zsh -l -i",
    "2 window(s) would open in Ghostty"));

  const one = launch("--dry-run", TWO);
  assert.equal(one.status, 0, one.stderr);
  assert.ok(one.stdout.includes(`--resume ${TWO}`) && !one.stdout.includes(ONE), one.stdout);
  assert.ok(one.stdout.trim().endsWith("1 window(s) would open in Ghostty"), one.stdout);

  // A folder with a space or an apostrophe in it is quoted for the shell that runs the
  // script - and it is the window's folder that is dropped, not the one the session is
  // resumed in, so a session whose folder is gone still opens.
  writeFileSync(list, JSON.stringify({ sessions: [
    { id: ONE, cwd: "/Users/me/Projects/it's here", file: "", title: "One", since: "" },
    { id: TWO, cwd: "/nope/moved-away", file: "", title: "Two", since: "" },
  ] }));
  const awkward = launch("--dry-run");
  assert.equal(awkward.status, 0, awkward.stderr);
  assert.ok(awkward.stdout.includes(
    `        /bin/omp --cwd '/Users/me/Projects/it'\\''s here' --resume ${ONE}`), awkward.stdout);

  // An argument that is not a session id is refused, not passed to a shell.
  const bogus = launch("--dry-run", "not-an-id; rm -rf ~");
  assert.equal(bogus.status, 2);
  assert.ok(bogus.stderr.includes("usage:"), bogus.stderr);
});

test("a reminded window stays open at the session's folder when omp quits", () => {
  const home = mkdtempSync(join(tmpdir(), "indef-stay-"));
  const apps = join(home, "apps");
  mkdirSync(join(apps, "Ghostty.app"), { recursive: true });
  const list = join(home, "remembered.json");
  writeFileSync(list, JSON.stringify({ sessions: [
    { id: ONE, cwd: home, file: "", title: "One", since: "" },
  ] }));
  const launch = (shell) => spawnSync("node", [join(PROJECT, "remind.mjs"), "--dry-run"], {
    encoding: "utf8",
    env: { ...process.env, PI_INDEFINITE_REMEMBERED: list, PI_INDEFINITE_OMP_BIN: "/bin/omp",
      PI_INDEFINITE_TERMINAL: "ghostty", PI_INDEFINITE_TERMINAL_SEARCH: apps,
      PI_INDEFINITE_OPEN_SESSIONS: "", SHELL: shell },
  });

  // omp was the window's command, so quitting it closed the window and the folder with it.
  // The window now runs the session and `exec`s a shell in the folder the session worked in:
  // the quit lands on a prompt there, and only that shell's exit closes the window. The
  // script carries the folder as a `cd`, because that is what the prompt will be in.
  const stays = launch("/bin/zsh");
  assert.equal(stays.status, 0, stays.stderr);
  const lines = stays.stdout.trim().split("\n");
  assert.equal(lines[0], `window  ${join(home, "run", `${ONE}.command`)}`);
  assert.equal(lines[4], `        cd ${home}`);
  assert.equal(lines[5], `        /bin/omp --cwd ${home} --resume ${ONE}`);
  assert.equal(lines[6], "        exec /bin/zsh -l -i");

  // A `SHELL` the surface cannot exec would leave a window that dies the moment the session
  // ends - the old behaviour with extra steps - so a shell that is not there is not used.
  const missing = launch("/nope/no-such-shell");
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout, stays.stdout);
  assert.ok(!missing.stdout.includes("no-such-shell"), missing.stdout);
});

test("/indef do arms mode and continues with the operator message when stuck with no open TODOs and no plan", async () => {
  sandbox();
  const session = host({ sessionId: SELF });
  await session.start();

  await session.run("do fix the failing auth test in packages/api, then run the suite");
  assert.ok(session.notices.at(-1).message.includes("Indefinite mode on (do)"));

  const branch = session.ctx.sessionManager.getBranch();
  branch.length = 0;
  branch.push({ type: "message", message: { role: "assistant", id: "a1", content: [{ type: "text", text: "stuck" }] } });
  await session.handlers.get("agent_end")({ message: { role: "assistant", id: "a1" } }, session.ctx);
  await new Promise((r) => setTimeout(r, 250));

  const continuation = branch.find((e) => e?.customType === "indefinite-continuation");
  assert.ok(continuation, "expected indefinite continuation");
  assert.equal(continuation.data, "fix the failing auth test in packages/api, then run the suite");
});

test("/indef do does not override open TODO or armed plan continuation", async () => {
  sandbox();
  const session = host({ sessionId: SELF });
  await session.start();
  await session.run("do keep going with my message");

  const branch = session.ctx.sessionManager.getBranch();
  branch.length = 0;
  branch.push(
    { type: "custom", customType: "user_todo_edit", data: { phases: [{ name: "Work", tasks: [{ content: "finish task", status: "pending" }] }] } },
    { type: "message", message: { role: "assistant", id: "a1", content: [{ type: "text", text: "stopped" }] } },
  );
  await session.handlers.get("agent_end")({ message: { role: "assistant", id: "a1" } }, session.ctx);
  await new Promise((r) => setTimeout(r, 250));
  const continuation = branch.find((e) => e?.customType === "indefinite-continuation");
  assert.ok(continuation);
  assert.notEqual(continuation.data, "keep going with my message");
  assert.match(String(continuation.data), /INDEFINITE MODE|Continue\./);
});

// A short socket path also works under macOS's small sun_path limit. Only an
// existing room can be attached: the fixture never accepts create/open requests.
async function mesh(t, ids = [ONE]) {
  const dir = mkdtempSync("/tmp/indef-mesh-");
  process.env.OMP_DAEMON_DIR = dir;
  const priorNetwork = process.env.PI_INDEFINITE_NETWORK_STATE;
  process.env.PI_INDEFINITE_NETWORK_STATE = "online";
  writeFileSync(join(dir, "token"), "test-token\n", { mode: 0o600 });
  const room = { ids, v: 1, agents: 3, receipt: { outcome: "woken" }, clients: [], sent: [] };
  const sockets = new Set();
  const line = (frame) => JSON.stringify(frame) + "\n";
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const input = createInterface({ input: socket });
    let joined = false;
    const roster = () => line({ t: "roster", peers: room.ids.map((sessionId, i) => ({
      sessionId, pid: 101 + i, sessionFile: null, project: "/project", status: "idle", agents: [],
    })) });
    input.on("line", (value) => {
      const frame = JSON.parse(value);
      if (frame.client) {
        if (frame.v !== 1 || frame.token !== "test-token" || !Number.isSafeInteger(frame.client.pid)
            || typeof frame.client.build !== "string" || !Array.isArray(frame.client.exe)) {
          return socket.end(line({ error: "Daemon authentication failed" }));
        }
        room.clients.push(frame.client.pid);
        return socket.write(line({ v: room.v, daemon: { pid: 99, build: "test" }, caps: { agents: room.agents } }));
      }
      if (frame.op === "attach" && frame.unit.kind === "agents" && frame.unit.scope.kind === "global" && frame.unit.key === "room") {
        if (room.attachError) return socket.end(line({ id: frame.id, ok: false, error: room.attachError }));
        joined = true;
        // The attach response and first tunnel message can arrive in the same packet.
        return socket.write(line({ id: frame.id, ok: true, result: { unit: { id: "room-id" } } }) + roster());
      }
      if (!joined || frame.t !== "send") return socket.end(line({ id: frame.id, ok: false, error: "unexpected operation" }));
      room.sent.push(frame);
      // Neither a changing roster nor an unrelated receipt completes this delivery.
      socket.write(roster() + line({ t: "receipt", id: "unrelated", receipt: { to: "Main", outcome: "injected" } }));
      if (room.receipt) socket.write(line({ t: "receipt", id: frame.id, receipt: { to: "Main", ...room.receipt } }));
    });
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    delete process.env.OMP_DAEMON_DIR;
    if (priorNetwork === undefined) delete process.env.PI_INDEFINITE_NETWORK_STATE;
    else process.env.PI_INDEFINITE_NETWORK_STATE = priorNetwork;
  });
  server.listen(join(dir, "daemon.sock"));
  await once(server, "listening");
  return room;
}

test("/indef notify sends one wakeup to the open main session and reports its receipt", async (t) => {
  sandbox();
  const room = await mesh(t, [TWO, undefined, ONE]);
  const session = host();
  await session.start();
  for (const outcome of ["woken", "injected", "revived"]) {
    room.receipt = { outcome };
    await session.run(`notify ${outcome === "woken" ? ONE : ONE.slice(0, 8).toUpperCase()}`);
    const notice = session.notices.at(-1);
    assert.equal(notice.level, "info", notice.message);
    assert.ok(notice.message.includes(ONE) && notice.message.includes(outcome), notice.message);
  }
  assert.equal(room.sent.length, 3);
  for (const wake of room.sent) {
    assert.equal(wake.toPid, 103);
    assert.equal(wake.to, "Main");
    assert.equal(wake.from, "Main");
    assert.match(wake.body, /wakeup.*\/indef notify/i);
    assert.ok(wake.body.includes(SELF));
    assert.match(wake.body, /no reply/i);
  }
  assert.ok(!room.clients.includes(process.pid), "must not displace the sender's own mesh tunnel");
  assert.equal(new Set(room.clients).size, 1, "honor the per-peer wake budget across requests");
  assert.deepEqual(session.ctx.sessionManager.getBranch(), [], "no local turn or arming");
  assert.deepEqual(session.runs, [], "never launch a window");
  assert.deepEqual(session.remembered(), []);
});

test("/indef notify completes one open id, not all, and rechecks a closed window at send time", async (t) => {
  const home = sandbox();
  const file = writeSession(home, "-project", ONE, "/project", "Open earlier");
  const session = host({ ps: "  101 omp", lsof: `p101\nn${file}\n` });
  await session.start();
  await session.run(`remember ${ONE}`);
  assert.deepEqual((await session.completions("not")).map((c) => c.value), ["notify"]);
  assert.deepEqual((await session.completions("notify 01aa")).map((c) => c.value), [`notify ${ONE}`]);
  assert.ok(!(await session.completions("notify ")).some((c) => c.label === "all"));
  assert.deepEqual(await session.completions(`notify ${ONE} `), []);
  const room = await mesh(t, [TWO]);
  await session.run(`notify ${ONE}`);
  assert.equal(session.notices.at(-1).level, "warning");
  assert.match(session.notices.at(-1).message, /not open/);
  assert.deepEqual(room.sent, []);
  assert.deepEqual(session.remembered().map((s) => s.id), [ONE]);
  assert.ok(!session.runs.some((cmd) => cmd.includes("remind.mjs")));
});

test("/indef notify refuses malformed and ambiguous targets without waking a different session", async (t) => {
  sandbox();
  const room = await mesh(t, [ONE, ONE.replace("1111", "9999")]);
  const session = host();
  await session.start();
  for (const arg of ["", "all", ONE.slice(0, 7), `${ONE} ${TWO}`, "../not-a-session"]) {
    await session.run(`notify ${arg}`);
    assert.match(session.notices.at(-1).message, /\/indef notify <session_id>/);
  }
  assert.deepEqual(room.clients, [], "reject invalid input before contacting the daemon");
  await session.run(`notify ${ONE.slice(0, 8)}`);
  assert.match(session.notices.at(-1).message, /ambiguous/);
  room.ids = [ONE, ONE];
  await session.run(`notify ${ONE}`);
  assert.match(session.notices.at(-1).message, /ambiguous/);
  assert.deepEqual(room.sent, []);
});

test("/indef notify warns on a missing daemon, incompatible protocol or unavailable room", async (t) => {
  sandbox();
  const session = host();
  await session.start();
  const send = async (why) => {
    await session.run(`notify ${ONE}`);
    assert.equal(session.notices.at(-1).level, "warning");
    assert.match(session.notices.at(-1).message, why);
  };
  await send(/daemon unavailable/i);
  assert.equal(existsSync(process.env.OMP_DAEMON_DIR), false);
  const room = await mesh(t);
  room.v = 2;
  await send(/incompatible/);
  room.v = 1;
  room.agents = 2;
  await send(/incompatible/);
  room.agents = 3;
  room.attachError = "Unknown agents unit room in global";
  await send(/Unknown agents unit/);
  assert.deepEqual(room.sent, []);
});

test("/indef notify reports a disappearing peer and an unconfirmed delivery without retrying", async (t) => {
  sandbox();
  const room = await mesh(t);
  const session = host();
  await session.start();
  room.receipt = { outcome: "failed", error: "Instance 101 left." };
  await session.run(`notify ${ONE}`);
  assert.equal(session.notices.at(-1).level, "warning");
  assert.match(session.notices.at(-1).message, /Instance 101 left/);
  room.receipt = null;
  await session.run(`notify ${ONE}`);
  assert.equal(session.notices.at(-1).level, "warning");
  assert.match(session.notices.at(-1).message, /timed out.*unconfirmed/);
  assert.equal(room.sent.length, 2);
});

test("/indef notify during a turn waits for one clean stop across both hooks and leaves then intact", async (t) => {
  sandbox();
  const room = await mesh(t);
  const event = { stopReason: "stop", message: { role: "assistant", id: "a1" } };
  for (const first of ["session_stop", "agent_end"]) {
    const branch = [{ type: "message", id: "a1", message: { ...event.message, stopReason: "stop" } }];
    const session = host({ branch });
    await session.start();
    session.ctx.isIdle = () => false;
    if (first === "agent_end") await session.run("then keep this local turn");
    const before = room.sent.length;
    await session.run(`notify ${ONE}`);
    assert.match(session.notices.at(-1).message, /queued/);
    assert.equal(room.sent.length, before);
    const other = first === "session_stop" ? "agent_end" : "session_stop";
    assert.equal(await session.handlers.get(first)(event, session.ctx), undefined);
    assert.equal(await session.handlers.get(other)(event, session.ctx), undefined);
    assert.equal(room.sent.length, before + 1);
    const local = branch.filter((e) => e.customType === "indefinite-then").map((e) => e.data);
    assert.deepEqual(local, first === "agent_end" ? ["keep this local turn"] : []);
  }
});

test("/indef notify drops interrupted turns and session switches, and skips targets closed before stop", async (t) => {
  sandbox();
  const room = await mesh(t);
  const session = host();
  await session.start();
  session.ctx.isIdle = () => false;
  for (const [hook, event] of [["session_stop", { stopReason: "aborted" }], ["agent_end", { stopReason: "error" }],
    ["session_stop", { stopReason: "stop", willContinue: true }], ["session_switch", {}]]) {
    await session.run(`notify ${ONE}`);
    await session.handlers.get(hook)(event, session.ctx);
    await session.handlers.get("session_stop")({ stopReason: "stop" }, session.ctx);
  }
  assert.deepEqual(room.clients, []);
  await session.run(`notify ${ONE}`);
  room.ids = [];
  await session.handlers.get("session_stop")({ stopReason: "stop" }, session.ctx);
  assert.match(session.notices.at(-1).message, /not open/);
  assert.deepEqual(room.sent, []);
});

test("/indef then pushes its message once after a clean stop, then drops it", async () => {
  sandbox();
  const branch = [
    { type: "custom", customType: "user_todo_edit", data: { phases: [{ name: "Work", tasks: [{ content: "still open", status: "pending" }] }] } },
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "an actual answer" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();

  await session.run("then run the migration and verify it");
  assert.ok(session.notices.at(-1).message.includes("Indefinite then"));

  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a1" } }, session.ctx);
  const pushed = branch.filter((e) => e?.customType === "indefinite-then");
  assert.equal(pushed.length, 1, "a clean stop pushes the delayed message once");
  assert.equal(pushed[0].data, "run the migration and verify it");
  assert.equal(pushed[0].display, false, "delivery is the same hidden next-turn message /indef do uses");

  // Open TODOs do not matter: `then` is a one-shot chained message, not a stuck-run continuation.
  branch.push({ type: "message", id: "a2", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } });
  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a2" } }, session.ctx);
  assert.equal(branch.filter((e) => e?.customType === "indefinite-then").length, 1, "one-shot: never pushed twice");
});

test("/indef then is delivered through session_stop on a clean stop and consumed there", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("then check the build");

  const stop = await session.handlers.get("session_stop")({ stopReason: "stop", willContinue: false }, session.ctx);
  assert.equal(stop?.decision, "block");
  assert.equal(stop?.reason, "check the build");

  const later = await session.handlers.get("session_stop")({ stopReason: "stop", willContinue: false }, session.ctx);
  assert.equal(later, undefined, "a consumed `then` must not block later stops");
  await session.run("then");
  assert.ok(session.notices.at(-1).message.includes("off"), "the delayed message is gone");
});

test("/indef then breaks on truncated output and tool-call stops: no message pushed", async () => {
  for (const reason of ["length", "toolUse"]) {
    for (const hook of ["session_stop", "agent_end"]) {
      sandbox();
      const branch = [
        { type: "message", id: "a1", message: { role: "assistant", stopReason: reason, content: [{ type: "text", text: "partial" }] } },
      ];
      const session = host({ sessionId: SELF, branch });
      await session.start();
      await session.run("then push after the answer");

      if (hook === "session_stop") {
        const stop = await session.handlers.get("session_stop")({ stopReason: reason, willContinue: false }, session.ctx);
        assert.equal(stop, undefined, `${hook}/${reason} must not deliver the message`);
      } else {
        await session.handlers.get("agent_end")({ stopReason: reason, message: { role: "assistant", id: "a1" } }, session.ctx);
      }
      assert.equal(branch.filter((e) => e?.customType === "indefinite-then").length, 0,
        `${hook}/${reason} must drop the message — neither is an actual answer`);
      await session.run("then");
      assert.ok(session.notices.at(-1).message.includes("off"), `${hook}/${reason} leaves nothing pending`);
    }
  }
});

test("/indef then breaks on error, interrupt and other continuations: message dropped, nothing pushed", async () => {
  for (const event of [
    { stopReason: "error", willContinue: false },
    { stopReason: "aborted", willContinue: false },
    { stopReason: "stop", willContinue: true },
  ]) {
    sandbox();
    const branch = [
      { type: "message", id: "a1", message: { role: "assistant", stopReason: event.stopReason, content: [{ type: "text", text: "" }] } },
    ];
    const session = host({ sessionId: SELF, branch });
    await session.start();
    await session.run("then fix the release");

    const stop = await session.handlers.get("session_stop")(event, session.ctx);
    assert.equal(stop, undefined, `${event.stopReason}/${event.willContinue} must not deliver the message`);
    await session.handlers.get("agent_end")(event, session.ctx);
    assert.equal(branch.filter((e) => e?.customType === "indefinite-then").length, 0,
      `${event.stopReason}/${event.willContinue} must drop the message`);
    await session.run("then");
    assert.ok(session.notices.at(-1).message.includes("off"), "a broken `then` leaves nothing pending");
  }
});

test("/indef then breaks while offline or while an async job is still running", async () => {
  for (const kind of ["offline", "job"]) {
    sandbox();
    const prevNetwork = process.env.PI_INDEFINITE_NETWORK_STATE;
    if (kind === "offline") process.env.PI_INDEFINITE_NETWORK_STATE = "offline";
    try {
      const branch = [
        { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
      ];
      const session = host({ sessionId: SELF, branch });
      await session.start();
      if (kind === "job") session.ctx.getAsyncJobSnapshot = () => ({ running: [{ id: "j1" }] });
      await session.run("then push after this turn");

      const stop = await session.handlers.get("session_stop")({ stopReason: "stop" }, session.ctx);
      assert.equal(stop, undefined, `${kind} must not deliver the message`);
      await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a1" } }, session.ctx);
      assert.equal(branch.filter((e) => e?.customType === "indefinite-then").length, 0, `${kind} must drop the message`);
    } finally {
      if (prevNetwork === undefined) delete process.env.PI_INDEFINITE_NETWORK_STATE;
      else process.env.PI_INDEFINITE_NETWORK_STATE = prevNetwork;
    }
  }
});

test("/indef then survives a session restart and is offered in completions", async () => {
  sandbox();
  const branch = [
    { type: "custom", customType: "indefinite", data: { mode: "off", thenMessage: "finish after restart" } },
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();

  const completions = await session.completions("");
  assert.ok(completions.some((c) => c.label === "then"), "the verb is offered in the popup");

  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a1" } }, session.ctx);
  const pushed = branch.filter((e) => e?.customType === "indefinite-then");
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].data, "finish after restart");
});

test("/indef do shows the exact injected message as an operator notice", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("do fix the auth test");
  session.notices.length = 0;

  const stop = await session.handlers.get("session_stop")({ stopReason: "stop", willContinue: false }, session.ctx);
  assert.equal(stop?.decision, "block");
  const notice = session.notices.find((n) => n.message.includes("Indefinite do → injecting next turn:"));
  assert.ok(notice, "an injected do message must be shown to the operator");
  assert.ok(notice.message.endsWith(stop.reason), "the notice must show the exact text injected");
  await session.run(""); // disarm and cancel escalation
});

test("/indef then shows the exact injected message as an operator notice", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("then check the build");
  session.notices.length = 0;

  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a1" } }, session.ctx);
  const injected = branch.filter((e) => e?.customType === "indefinite-then");
  assert.equal(injected.length, 1);
  const notice = session.notices.find((n) => n.message.includes("Indefinite then → injecting next turn:"));
  assert.ok(notice, "an injected then message must be shown to the operator");
  assert.ok(notice.message.endsWith(injected[0].data), "the notice must show the exact text injected");
});

test("/indef plan shows the exact injected reminder as an operator notice", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  session.pi.exec = async () => ({ code: 1, stdout: "", stderr: "" });
  try {
    await session.run('plan {"checks":[{"desc":"never","cmd":"exit 1"}]}');
    session.notices.length = 0;

    const stop = await session.handlers.get("session_stop")({ stopReason: "stop", willContinue: false }, session.ctx);
    assert.equal(stop?.decision, "block");
    const notice = session.notices.find((n) => n.message.includes("Indefinite plan → injecting next turn:"));
    assert.ok(notice, "an injected plan reminder must be shown to the operator");
    assert.ok(notice.message.endsWith(stop.reason), "the notice must show the exact text injected");
  } finally {
    await session.run("plan off"); // clear the recheck timer even when an assertion fails
  }
});

test("a broken then chain shows no injection notice", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "error", content: [{ type: "text", text: "" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("then fix the release");
  session.notices.length = 0;

  await session.handlers.get("session_stop")({ stopReason: "error", willContinue: false }, session.ctx);
  await session.handlers.get("agent_end")({ stopReason: "error", message: { role: "assistant", id: "a1" } }, session.ctx);
  assert.ok(!session.notices.some((n) => n.message.includes("injecting next turn")),
    "nothing injected means nothing shown");
});

test("/indef then breaks on a pending user message and on a user stop", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("then push after the answer");
  session.ctx.hasPendingMessages = () => true;

  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a1" } }, session.ctx);
  assert.equal(branch.filter((e) => e?.customType === "indefinite-then").length, 0, "a user turn wins and breaks the chain");

  session.ctx.hasPendingMessages = () => false;
  await session.run("then push after the next answer");
  await session.run(""); // bare /indef arms
  await session.run(""); // bare /indef stops the run — a user stop breaks the chain
  branch.push({ type: "message", id: "a2", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } });
  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a2" } }, session.ctx);
  assert.equal(branch.filter((e) => e?.customType === "indefinite-then").length, 0, "an operator stop drops the pending message");
  await session.run("status");
  assert.ok(!session.notices.at(-1).message.includes("then"), "status no longer reports a pending then");
});

test("/indef then stacks messages and pushes one after each clean agent_end", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer 1" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();

  await session.run("then first follow-up");
  await session.run("then second follow-up");
  await session.run("then third follow-up");
  await session.run("then");
  assert.ok(session.notices.at(-1).message.includes("first follow-up"));
  assert.ok(session.notices.at(-1).message.includes("third follow-up"), "bare then shows the whole pending queue");

  for (const [id, expected] of [["a2", "first follow-up"], ["a3", "second follow-up"], ["a4", "third follow-up"]]) {
    await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id } }, session.ctx);
    const pushed = branch.filter((e) => e?.customType === "indefinite-then");
    assert.equal(pushed.at(-1)?.data, expected, `${id} pushes ${expected}`);
    branch.push({ type: "message", id, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } });
  }

  assert.deepEqual(
    branch.filter((e) => e?.customType === "indefinite-then").map((e) => e.data),
    ["first follow-up", "second follow-up", "third follow-up"],
  );
  await session.run("then");
  assert.ok(session.notices.at(-1).message.includes("off"), "the queue is empty after the last delivery");
});

test("/indef then delivers one queued message per clean session_stop, never two for one turn", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("then A");
  await session.run("then B");

  const stop = session.handlers.get("session_stop");
  const first = await stop({ stopReason: "stop", willContinue: false }, session.ctx);
  assert.equal(first?.decision, "block");
  assert.equal(first?.reason, "A");

  const sameTurn = await stop({ stopReason: "stop", willContinue: false }, session.ctx);
  assert.equal(sameTurn, undefined, "a second stop for the same turn must not deliver B early");
  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a1" } }, session.ctx);
  assert.equal(branch.filter((e) => e?.customType === "indefinite-then").length, 0,
    "agent_end for the same turn must not deliver B early either");

  await session.run("then C"); // queued after B while the chain is running
  branch.push({ type: "message", id: "a2", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } });
  const second = await stop({ stopReason: "stop", willContinue: false }, session.ctx);
  assert.equal(second?.reason, "B");

  branch.push({ type: "message", id: "a3", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } });
  const third = await stop({ stopReason: "stop", willContinue: false }, session.ctx);
  assert.equal(third?.reason, "C");

  branch.push({ type: "message", id: "a4", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } });
  assert.equal(await stop({ stopReason: "stop", willContinue: false }, session.ctx), undefined, "nothing left after C");
});

test("/indef then drops the whole queue when a turn breaks", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("then first follow-up");
  await session.run("then second follow-up");

  await session.handlers.get("session_stop")({ stopReason: "error", willContinue: false }, session.ctx);
  await session.run("then");
  assert.ok(session.notices.at(-1).message.includes("off"), "a broken chain leaves no pending messages");

  branch.push({ type: "message", id: "a2", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } });
  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a2" } }, session.ctx);
  assert.equal(branch.filter((e) => e?.customType === "indefinite-then").length, 0, "no queued message survives the break");
});

test("/indef then restores a whole queue after a session restart", async () => {
  sandbox();
  const branch = [
    { type: "custom", customType: "indefinite", data: { mode: "off", thenQueue: ["one", "two"] } },
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();

  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a1" } }, session.ctx);
  branch.push({ type: "message", id: "a2", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } });
  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a2" } }, session.ctx);
  assert.deepEqual(branch.filter((e) => e?.customType === "indefinite-then").map((e) => e.data), ["one", "two"]);
});

test("/indef then owns a clean stop even when indefinite mode is armed", async () => {
  for (const order of ["agent_end first", "session_stop first"]) {
    sandbox();
    const branch = [
      { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
    ];
    const session = host({ sessionId: SELF, branch });
    await session.start();
    await session.run(""); // arm
    await session.run("then PAYLOAD");

    if (order === "agent_end first") {
      await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a1" } }, session.ctx);
      const stop = await session.handlers.get("session_stop")({ stopReason: "stop", willContinue: false }, session.ctx);
      assert.equal(stop, undefined, `${order}: session_stop must not launch a second next turn`);
      assert.deepEqual(branch.filter((e) => e?.customType === "indefinite-then").map((e) => e.data), ["PAYLOAD"]);
    } else {
      const stop = await session.handlers.get("session_stop")({ stopReason: "stop", willContinue: false }, session.ctx);
      assert.equal(stop?.reason, "PAYLOAD");
      await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a1" } }, session.ctx);
      assert.deepEqual(branch.filter((e) => e?.customType === "indefinite-then").map((e) => e.data), [],
        "session_stop delivers through its block reason, not a branch entry");
    }

    assert.equal(branch.filter((e) => e?.customType === "indefinite-continuation").length, 0,
      `${order}: one stop delivers one next turn, not then + indefinite continuation`);
  }
});

test("/indef then keeps one head per turn when agent_end's id is not on the branch yet", async () => {
  sandbox();
  // The branch still names the previous turn; agent_end carries the new assistant id.
  const branch = [
    { type: "message", id: "a0", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "old" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("then A");
  await session.run("then B");

  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a1" } }, session.ctx);
  assert.deepEqual(branch.filter((e) => e?.customType === "indefinite-then").map((e) => e.data), ["A"]);
  assert.equal(await session.handlers.get("session_stop")({ stopReason: "stop", willContinue: false }, session.ctx), undefined,
    "session_stop has no event id and must still recognise the delivered turn");

  await session.handlers.get("before_agent_start")({}, session.ctx);
  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a2" } }, session.ctx);
  assert.deepEqual(branch.filter((e) => e?.customType === "indefinite-then").map((e) => e.data), ["A", "B"]);
});

test("/indef then still owns the stop when the operator arms between hooks", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("then A");
  await session.run("then B");

  const stop = await session.handlers.get("session_stop")({ stopReason: "stop", willContinue: false }, session.ctx);
  assert.equal(stop?.reason, "A");
  await session.run(""); // arm, without a new agent turn
  await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a1" } }, session.ctx);
  assert.equal(branch.filter((e) => e?.customType === "indefinite-continuation").length, 0);
  await session.run("then");
  assert.ok(session.notices.at(-1).message.includes("B"), "B waits for a new turn");
});

test("/indef then is dropped when the hours deadline expires before agent_end", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();

  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    await session.run("hours 1");
    await session.run("then after the deadline");
    fakeNow += 2 * 3_600_000;
    await session.handlers.get("agent_end")({ stopReason: "stop", message: { role: "assistant", id: "a1" } }, session.ctx);
    assert.equal(branch.filter((e) => e?.customType === "indefinite-then").length, 0, "a disarm drops the pending chain");
    await session.run("status");
    assert.ok(session.notices.at(-1).message.includes("Indefinite: off"));
  } finally {
    Date.now = realNow;
  }
});

test("PI_INDEFINITE_DISABLE=1 suppresses restoring armed state in headless resumes without erasing it", async () => {
  sandbox();
  const prev = process.env.PI_INDEFINITE_DISABLE;
  process.env.PI_INDEFINITE_DISABLE = "1";
  try {
    const branch = [
      { type: "custom", customType: "indefinite", data: { mode: "on", armed: true } },
      { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
    ];
    const session = host({ sessionId: SELF, branch });
    await session.start();

    const stopRes = await session.handlers.get("session_stop")({}, session.ctx);
    assert.equal(stopRes, undefined);
    await session.handlers.get("agent_end")({ message: { role: "assistant", id: "a1" } }, session.ctx);

    const continuations = branch.filter((e) => e?.customType === "indefinite-continuation");
    assert.equal(continuations.length, 0);
    const persistedOff = branch.filter((e) => e?.customType === "indefinite" && e?.data?.mode === "off");
    assert.equal(persistedOff.length, 0, "must not overwrite saved armed state in the session branch");
  } finally {
    if (prev === undefined) delete process.env.PI_INDEFINITE_DISABLE;
    else process.env.PI_INDEFINITE_DISABLE = prev;
  }
});

test("a new user message cancels pending silent-continuation escalation", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "paused" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("");

  const stopRes = await session.handlers.get("session_stop")({}, session.ctx);
  assert.equal(stopRes?.decision, "block");

  // Simulate an external/extension user message arriving.
  branch.push({ type: "message", id: "u2", message: { role: "user", content: "[external event] run=r status=alert" } });
  await new Promise((r) => setTimeout(r, 260));

  const escalated = branch.filter((e) => e?.customType === "indefinite-continuation");
  assert.equal(escalated.length, 0, "user message should stand down the full reminder escalation");
});

test("remembered.json written by /indef remember is readable by remind.mjs, and existing {sessions} format is preserved", async () => {
  const home = sandbox();
  writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  writeSession(home, "-Projects-b", TWO, "/Users/me/Projects/b", "Two");
  const list = join(home, ".omp/agent/indefinite/remembered.json");
  // Simulate an existing on-disk file in { sessions: [...] } format.
  writeFileSync(list, JSON.stringify({ sessions: [{ id: ONE, cwd: "/Users/me/Projects/a", title: "One" }] }, null, 2));

  const session = host({ sessionId: TWO });
  await session.start();
  await session.run("remember");

  assert.deepEqual(session.remembered().map((s) => s.id).sort(), [ONE, TWO],
    "existing {sessions} entries must not be lost");

  const dry = spawnSync("node", [join(PROJECT, "remind.mjs"), "--dry-run"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, PI_INDEFINITE_OMP_BIN: "/bin/omp", PI_INDEFINITE_OPEN_SESSIONS: "", SHELL: "/bin/zsh" },
  });
  assert.equal(dry.status, 0, `remind.mjs failed on remembered.json written by extension: ${dry.stderr}`);
  assert.ok(dry.stdout.includes(`--resume ${ONE}`), dry.stdout);
  assert.ok(dry.stdout.includes(`--resume ${TWO}`), dry.stdout);
});

test("PI_INDEFINITE_DIR overrides state directory in both extension and remind.mjs", async () => {
  const home = sandbox();
  const customDir = mkdtempSync(join(tmpdir(), "indef-custom-dir-"));
  const prevDir = process.env.PI_INDEFINITE_DIR;
  process.env.PI_INDEFINITE_DIR = customDir;
  try {
    writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
    const session = host({ sessionId: ONE });
    await session.start();
    await session.run("remember");

    const customList = join(customDir, "remembered.json");
    assert.ok(existsSync(customList), "extension must write remembered.json under PI_INDEFINITE_DIR");
    const dry = spawnSync("node", [join(PROJECT, "remind.mjs"), "--dry-run"], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, PI_INDEFINITE_DIR: customDir, PI_INDEFINITE_OMP_BIN: "/bin/omp", PI_INDEFINITE_OPEN_SESSIONS: "", SHELL: "/bin/zsh" },
    });
    assert.equal(dry.status, 0, `remind.mjs must read PI_INDEFINITE_DIR: ${dry.stderr}`);
    assert.ok(dry.stdout.includes(`--resume ${ONE}`), dry.stdout);
  } finally {
    if (prevDir === undefined) delete process.env.PI_INDEFINITE_DIR;
    else process.env.PI_INDEFINITE_DIR = prevDir;
  }
});

test("scope allows writing new non-existent files inside approved roots and blocks outside", async () => {
  const home = sandbox();
  const allowedDir = join(home, "allowed");
  mkdirSync(allowedDir, { recursive: true });
  const session = host({ sessionId: SELF });
  await session.start();
  await session.run(`scope ${allowedDir}`);

  const insideNew = await session.handlers.get("tool_call")({
    toolName: "write",
    input: { path: join(allowedDir, "does-not-exist-yet.txt") },
  }, session.ctx);
  assert.equal(insideNew, undefined, "new file inside approved root must be allowed");

  const outsideNew = await session.handlers.get("tool_call")({
    toolName: "write",
    input: { path: join(home, "outside.txt") },
  }, session.ctx);
  assert.equal(outsideNew?.block, true, "file outside approved root must be blocked");

  // A dangling symlink in a directory must not hide an unsafe symlink sibling.
  const scanDir = join(allowedDir, "scan");
  mkdirSync(scanDir, { recursive: true });
  symlinkSync(join(allowedDir, "missing-target"), join(scanDir, "a-dangling"));
  symlinkSync("/etc/hosts", join(scanDir, "z-escape"));
  const readDir = await session.handlers.get("tool_call")({
    toolName: "grep",
    input: { path: scanDir },
  }, session.ctx);
  assert.equal(readDir?.block, true, "unsafe symlink sibling after a dangling symlink must still be blocked");
});

test("/indef do message is delivered via session_stop when no open TODOs and no plan", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "stuck" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("do run the verification script and fix failures");

  const stopRes = await session.handlers.get("session_stop")({}, session.ctx);
  assert.equal(stopRes?.decision, "block");
  assert.equal(stopRes?.reason, "run the verification script and fix failures");

  // With an open TODO, session_stop falls back to the generic silent continuation.
  branch.push(
    { type: "custom", customType: "user_todo_edit", data: { phases: [{ name: "Work", tasks: [{ content: "finish", status: "pending" }] }] } },
    { type: "message", id: "a2", message: { role: "assistant", content: [{ type: "text", text: "paused" }] } },
  );
  const stopWithTodo = await session.handlers.get("session_stop")({}, session.ctx);
  assert.equal(stopWithTodo?.decision, "block");
  assert.match(String(stopWithTodo?.reason), /Continue\./);
  await session.run(""); // disarm to cancel escalation timer
});

test("silent continuation escalates after PI_INDEFINITE_FAST grace window when model stays silent", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "paused" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("");

  const stopRes = await session.handlers.get("session_stop")({}, session.ctx);
  assert.equal(stopRes?.decision, "block");

  await new Promise((r) => setTimeout(r, 280));
  const escalated = branch.filter((e) => e?.customType === "indefinite-continuation" && e?.display === true);
  assert.equal(escalated.length, 1, "silence beyond PI_INDEFINITE_FAST grace must escalate with full reminder");
  assert.match(String(escalated[0].data), /INDEFINITE MODE is armed/);
});

test("session_stop respects aborted turns and does not block user interrupts", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("");

  const stopRes = await session.handlers.get("session_stop")({ stopReason: "aborted", willContinue: false }, session.ctx);
  assert.equal(stopRes, undefined, "aborted stop must disarm instead of blocking");
  await session.run("status");
  assert.ok(session.notices.at(-1).message.includes("Indefinite: off"), session.notices.at(-1).message);
});

test("remember completions reuse cached openSessions scan within TTL", async () => {
  const home = sandbox();
  const one = writeSession(home, "-Projects-a", ONE, "/Users/me/Projects/a", "One");
  const session = host({ sessionId: SELF, ps: "  111 omp", lsof: `p111\nn${one}\n` });
  await session.start();

  await session.completions("remember ");
  const afterFirst = session.runs.length;
  await session.completions("remember 0");
  await session.completions("remember 01");
  assert.equal(session.runs.length, afterFirst, "repeated remember completions within TTL must reuse cached scan");
});

test("/indef hours validates strict positive numbers and clears stale plan when switching from plan mode", async () => {
  sandbox();
  const branch = [];
  const session = host({ sessionId: SELF, branch });
  await session.start();

  await session.run('plan {"checks":[{"desc":"never","cmd":"exit 1"}]}');
  await session.run("hours 2");
  await session.run("status");
  assert.ok(session.notices.at(-1).message.includes("Indefinite: on"), session.notices.at(-1).message);
  assert.ok(!session.notices.at(-1).message.includes("plan 1"), session.notices.at(-1).message);
  const lastStored = [...branch].reverse().find((e) => e?.customType === "indefinite")?.data;
  assert.equal(lastStored?.plan, undefined, "switching from plan mode to hours must drop stored plan");

  await session.run("hours 2abc");
  assert.equal(session.notices.at(-1).level, "warning", "trailing junk in hours must be rejected");
  await session.run("hours bogus");
  assert.equal(session.notices.at(-1).level, "warning", "invalid arg must warn even when timer is active");

  await session.run(""); // disarm
});

test("/indef remember rejects missing or invalid current session id", async () => {
  sandbox();
  const session = host({ sessionId: "" });
  await session.start();
  await session.run("remember");
  assert.equal(session.notices.at(-1).level, "warning");
  assert.deepEqual(session.remembered(), []);
});

test("remind.mjs rejects unknown --flags", () => {
  const dir = mkdtempSync(join(tmpdir(), "indef-remind-flag-"));
  const list = join(dir, "remembered.json");
  writeFileSync(list, JSON.stringify({ sessions: [{ id: ONE, cwd: dir, title: "One" }] }));
  const res = spawnSync("node", [join(PROJECT, "remind.mjs"), "--unknown-flag"], {
    encoding: "utf8",
    env: { ...process.env, PI_INDEFINITE_REMEMBERED: list, PI_INDEFINITE_OPEN_SESSIONS: "" },
  });
  assert.equal(res.status, 2);
  assert.ok(res.stderr.includes("usage:"), res.stderr);
});

test("/indef no-questions blocks ask/propose and injects autonomous directive regardless of /indef mode", async () => {
  sandbox();
  const branch = [];
  const session = host({ sessionId: SELF, branch });
  await session.start();

  // Mode is off by default; ask is allowed before enabling no-questions.
  assert.equal(await session.handlers.get("tool_call")({ toolName: "ask", input: {} }, session.ctx), undefined);
  assert.equal(await session.handlers.get("tool_call")({ toolName: "propose", input: {} }, session.ctx), undefined);
  assert.equal(await session.handlers.get("before_agent_start")?.({ prompt: "hi", systemPrompt: ["base"] }, session.ctx), undefined);

  // Bare `/indef no-questions` toggles ON while /indef mode stays OFF.
  await session.run("no-questions");
  assert.ok(session.notices.at(-1).message.includes("No-questions mode ON"), session.notices.at(-1).message);
  await session.run("status");
  assert.ok(session.notices.at(-1).message.includes("Indefinite: off"), session.notices.at(-1).message);
  assert.ok(session.notices.at(-1).message.includes("no-questions on"), session.notices.at(-1).message);

  // `ask` and `propose` are blocked even though indefinite mode is off.
  const askRes = await session.handlers.get("tool_call")({ toolName: "ask", input: { questions: [] } }, session.ctx);
  assert.equal(askRes?.block, true);
  assert.match(String(askRes?.reason), /Decide yourself/i);
  const proposeRes = await session.handlers.get("tool_call")({ toolName: "propose", input: {} }, session.ctx);
  assert.equal(proposeRes?.block, true);

  // `before_agent_start` injects autonomous directive for both array and string systemPrompt, idempotently.
  const arrPrompt = await session.handlers.get("before_agent_start")({ prompt: "automated event", systemPrompt: ["base"] }, session.ctx);
  assert.ok(Array.isArray(arrPrompt?.systemPrompt));
  assert.equal(arrPrompt.systemPrompt.length, 2);
  assert.match(arrPrompt.systemPrompt[1], /<no-questions-mode>/);
  assert.equal(
    await session.handlers.get("before_agent_start")({ prompt: "again", systemPrompt: arrPrompt.systemPrompt }, session.ctx),
    undefined,
    "must not duplicate directive when already present",
  );
  const strPrompt = await session.handlers.get("before_agent_start")({ prompt: "x", systemPrompt: "base" }, session.ctx);
  assert.match(String(strPrompt?.systemPrompt), /^base[\s\S]*<no-questions-mode>/);

  // When indefinite mode is OFF, session_stop and agent_end do NOT loop (event-driven sessions stay idle).
  branch.push({ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "Handled event." }] } });
  assert.equal(await session.handlers.get("session_stop")({}, session.ctx), undefined);
  await session.handlers.get("agent_end")({}, session.ctx);
  assert.equal(branch.filter((e) => e?.customType === "indefinite-continuation").length, 0);

  // Arming and disarming /indef must NOT turn off no-questions.
  await session.run("");
  await session.run("");
  assert.equal((await session.handlers.get("tool_call")({ toolName: "ask", input: {} }, session.ctx))?.block, true);

  // Explicit status / off / on / unknown arg + completions.
  await session.run("no-questions status");
  assert.ok(session.notices.at(-1).message.includes("No-questions mode ON"));
  const comps = await session.completions("no-questions ");
  assert.deepEqual(comps.map((c) => c.value), ["no-questions", "no-questions on", "no-questions off", "no-questions status"]);
  await session.run("no-questions bogus");
  assert.equal(session.notices.at(-1).level, "warning");
  await session.run("no-questions off");
  assert.equal(await session.handlers.get("tool_call")({ toolName: "ask", input: {} }, session.ctx), undefined);
  assert.equal(await session.handlers.get("before_agent_start")({ prompt: "x", systemPrompt: ["base"] }, session.ctx), undefined);
  await session.run("no-questions on");
  assert.equal((await session.handlers.get("tool_call")({ toolName: "ask", input: {} }, session.ctx))?.block, true);

  // Persists across session_start and even under PI_INDEFINITE_DISABLE=1 (headless resume).
  const prev = process.env.PI_INDEFINITE_DISABLE;
  process.env.PI_INDEFINITE_DISABLE = "1";
  try {
    const resumed = host({ sessionId: SELF, branch });
    await resumed.start();
    assert.equal((await resumed.handlers.get("tool_call")({ toolName: "ask", input: {} }, resumed.ctx))?.block, true);
    assert.ok(await resumed.handlers.get("before_agent_start")({ prompt: "x", systemPrompt: ["base"] }, resumed.ctx));
  } finally {
    if (prev === undefined) delete process.env.PI_INDEFINITE_DISABLE;
    else process.env.PI_INDEFINITE_DISABLE = prev;
  }

  // Switching to a fresh session clears previous session's noQuestions state, and subagent session_start does not clobber parent.
  await session.handlers.get("session_start")({}, { ...session.ctx, agent: { kind: "sub" }, sessionManager: { getBranch: () => [], getSessionId: () => "sub-1" } });
  assert.equal((await session.handlers.get("tool_call")({ toolName: "ask", input: {} }, session.ctx))?.block, true,
    "subagent session_start must not clobber parent noQuestions state");

  const emptyCtx = { ...session.ctx, sessionManager: { getBranch: () => [], getSessionId: () => TWO } };
  await session.handlers.get("session_switch")({}, emptyCtx);
  assert.equal(await session.handlers.get("tool_call")({ toolName: "ask", input: {} }, emptyCtx), undefined,
    "session_switch to a clean session must reset noQuestions");
});

test("/indef hours disarms synchronously on session_stop when deadline passed during sleep", async () => {
  sandbox();
  const branch = [];
  const session = host({ sessionId: SELF, branch });
  await session.start();

  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    await session.run("hours 1");
    await session.run("status");
    assert.ok(session.notices.at(-1).message.includes("Indefinite: on"));

    // Simulate a 2-hour sleep jump where monotonic setTimeout did not fire while asleep.
    fakeNow += 2 * 3_600_000;
    branch.push({ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } });
    const stopRes = await session.handlers.get("session_stop")({}, session.ctx);
    assert.equal(stopRes, undefined, "expired hours deadline must disarm synchronously on session_stop");
    await session.run("status");
    assert.ok(session.notices.at(-1).message.includes("Indefinite: off"), session.notices.at(-1).message);
  } finally {
    Date.now = realNow;
  }
});

test("silent continuation escalation ignores a wall-clock sleep jump instead of firing early", async () => {
  sandbox();
  const branch = [];
  const prevFast = process.env.PI_INDEFINITE_FAST;
  process.env.PI_INDEFINITE_FAST = "1";
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  try {
    const session = host({ sessionId: SELF, branch });
    await session.start();
    await session.run("");
    branch.push({ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "Waiting." }] } });

    const stopRes = await session.handlers.get("session_stop")({}, session.ctx);
    assert.equal(stopRes?.decision, "block");

    // Wait 1 poll tick (~60ms) while jumping wall-clock forward by 1 hour (simulating sleep).
    offset += 3_600_000;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const escalated = branch.filter((e) => e?.customType === "indefinite-continuation" && e?.display === true);
    assert.equal(escalated.length, 0, "sleep jump on one poll tick must not trigger immediate escalation");

    // Disarm to cleanly cancel the background escalation watch.
    await session.run("");
  } finally {
    Date.now = realNow;
    if (prevFast === undefined) delete process.env.PI_INDEFINITE_FAST;
    else process.env.PI_INDEFINITE_FAST = prevFast;
  }
});

test("armed /indef pauses while network is offline and automatically resumes when back online", async () => {
  sandbox();
  const branch = [];
  const prevFast = process.env.PI_INDEFINITE_FAST;
  const prevNet = process.env.PI_INDEFINITE_NETWORK_STATE;
  process.env.PI_INDEFINITE_FAST = "1";
  process.env.PI_INDEFINITE_NETWORK_STATE = "offline";
  try {
    const session = host({ sessionId: SELF, branch });
    await session.start();
    await session.run("");
    branch.push({ type: "message", id: "a1", message: { role: "assistant", stopReason: "error", content: [{ type: "text", text: "" }] } });

    const stopRes = await session.handlers.get("session_stop")({ stopReason: "error" }, session.ctx);
    assert.equal(stopRes, undefined, "offline session_stop must pause instead of blocking/looping");
    await session.handlers.get("agent_end")({ stopReason: "error" }, session.ctx);
    const contsBefore = branch.filter((e) => e?.customType === "indefinite-continuation");
    assert.equal(contsBefore.length, 0, "must not inject continuation while offline");

    await session.run("status");
    assert.ok(session.notices.at(-1).message.includes("paused (offline)"), session.notices.at(-1).message);

    // Network comes back online: subscription wakes up, settles, and resumes automatically!
    process.env.PI_INDEFINITE_NETWORK_STATE = "online";
    await new Promise((resolve) => setTimeout(resolve, 140));
    const contsAfter = branch.filter((e) => e?.customType === "indefinite-continuation");
    assert.ok(contsAfter.length >= 1, "must deliver continuation once network returns");
    assert.ok(session.notices.some((n) => n.message.includes("network back online — resuming")));

    // Disarm cleanly cancels any background watcher.
    await session.run("");
  } finally {
    if (prevFast === undefined) delete process.env.PI_INDEFINITE_FAST;
    else process.env.PI_INDEFINITE_FAST = prevFast;
    if (prevNet === undefined) delete process.env.PI_INDEFINITE_NETWORK_STATE;
    else process.env.PI_INDEFINITE_NETWORK_STATE = prevNet;
  }
});

test("disarming while paused offline prevents auto-resume when network returns", async () => {
  sandbox();
  const branch = [];
  const prevFast = process.env.PI_INDEFINITE_FAST;
  const prevNet = process.env.PI_INDEFINITE_NETWORK_STATE;
  process.env.PI_INDEFINITE_FAST = "1";
  process.env.PI_INDEFINITE_NETWORK_STATE = "offline";
  try {
    const session = host({ sessionId: SELF, branch });
    await session.start();
    await session.run("");
    branch.push({ type: "message", id: "a1", message: { role: "assistant", stopReason: "error", content: [{ type: "text", text: "" }] } });
    await session.handlers.get("session_stop")({ stopReason: "error" }, session.ctx);
    // Operator disarms while offline.
    await session.run("");
    process.env.PI_INDEFINITE_NETWORK_STATE = "online";
    await new Promise((resolve) => setTimeout(resolve, 140));
    const conts = branch.filter((e) => e?.customType === "indefinite-continuation");
    assert.equal(conts.length, 0, "disarmed run must not resume when network returns");
  } finally {
    if (prevFast === undefined) delete process.env.PI_INDEFINITE_FAST;
    else process.env.PI_INDEFINITE_FAST = prevFast;
    if (prevNet === undefined) delete process.env.PI_INDEFINITE_NETWORK_STATE;
    else process.env.PI_INDEFINITE_NETWORK_STATE = prevNet;
  }
});

test("extension loads cleanly when optional host APIs are missing or throw", () => {
  const commands = new Map();
  const handlers = new Map();
  // Minimal pi exposing only `on` and `registerCommand` (no setLabel, logger, registerFlag).
  indefinite({
    on: (ev, fn) => handlers.set(ev, fn),
    registerCommand: (name, spec) => commands.set(name, spec),
  });
  assert.ok(commands.has("indef"), "indef command must register on minimal pi");
  assert.ok(handlers.has("session_stop"), "session_stop handler must register on minimal pi");

  // Throwing registerFlag must not prevent command registration.
  const commands2 = new Map();
  indefinite({
    setLabel: () => { throw new Error("renamed"); },
    logger: { info: () => { throw new Error("renamed"); } },
    registerFlag: () => { throw new Error("renamed"); },
    on: () => {},
    registerCommand: (name, spec) => commands2.set(name, spec),
  });
  assert.ok(commands2.has("indef"), "indef command must survive throwing registerFlag");
});

test("continuations send the OMP nextTurn + triggerTurn + agent attribution contract", async () => {
  sandbox();
  const branch = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } },
  ];
  const session = host({ sessionId: SELF, branch });
  await session.start();
  await session.run("then next step");
  await session.handlers.get("agent_end")({ stopReason: "stop" }, session.ctx);
  assert.equal(session.deliveries.length, 1);
  assert.equal(session.deliveries[0].message.attribution, "agent");
  assert.equal(session.deliveries[0].options?.deliverAs, "nextTurn");
  assert.equal(session.deliveries[0].options?.triggerTurn, true);
});

test("remind.mjs resolves terminals across macOS/Linux capabilities, overrides, and off/error modes", () => {
  const dir = mkdtempSync(join(tmpdir(), "indef-term-"));
  const apps = join(dir, "apps");
  mkdirSync(apps, { recursive: true });
  const list = join(dir, "remembered.json");
  writeFileSync(list, JSON.stringify({ sessions: [
    { id: ONE, cwd: dir, file: "", title: "One", since: "" },
  ] }));
  const runRemind = (extraEnv, ...args) => spawnSync(process.execPath, [join(PROJECT, "remind.mjs"), ...args], {
    encoding: "utf8",
    env: {
      HOME: dir,
      PATH: "",
      SHELL: "/bin/zsh",
      PI_INDEFINITE_REMEMBERED: list,
      PI_INDEFINITE_OMP_BIN: "/bin/omp",
      PI_INDEFINITE_TERMINAL_SEARCH: apps,
      ...extraEnv,
    },
  });

  // 1. Auto priority on macOS: Ghostty > iTerm2 > Terminal.app
  if (process.platform === "darwin") {
    mkdirSync(join(apps, "Ghostty.app"), { recursive: true });
    mkdirSync(join(apps, "iTerm.app"), { recursive: true });
    mkdirSync(join(apps, "Terminal.app"), { recursive: true });
    const g = runRemind({}, "--dry-run");
    assert.equal(g.status, 0, g.stderr);
    assert.ok(g.stdout.trim().endsWith("1 window(s) would open in Ghostty"), g.stdout);

    rmSync(join(apps, "Ghostty.app"), { recursive: true, force: true });
    const it = runRemind({}, "--dry-run");
    assert.equal(it.status, 0, it.stderr);
    assert.ok(it.stdout.trim().endsWith("1 window(s) would open in iTerm2"), it.stdout);

    rmSync(join(apps, "iTerm.app"), { recursive: true, force: true });
    const term = runRemind({}, "--dry-run");
    assert.equal(term.status, 0, term.stderr);
    assert.ok(term.stdout.trim().endsWith("1 window(s) would open in Terminal"), term.stdout);
  }

  // 2. Explicit terminal + custom app path with spaces (and missing explicit path -> exit 1).
  const customApp = join(apps, "My Terminal.app");
  mkdirSync(customApp, { recursive: true });
  const explicit = runRemind({ PI_INDEFINITE_TERMINAL: "terminal", PI_INDEFINITE_TERMINAL_APP: customApp }, "--dry-run");
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.ok(explicit.stdout.includes(`Terminal ('${customApp}')`), explicit.stdout);

  const missingExplicit = runRemind({ PI_INDEFINITE_TERMINAL: "terminal", PI_INDEFINITE_TERMINAL_APP: join(apps, "Nope.app") }, "--dry-run");
  assert.equal(missingExplicit.status, 1);
  assert.ok(missingExplicit.stderr.includes("does not exist"), missingExplicit.stderr);

  // 3. Empty search roots + empty PATH: dry-run exits 0 with hint, live exits 1.
  const emptyApps = join(dir, "empty-apps");
  mkdirSync(emptyApps, { recursive: true });
  const dryNone = runRemind({ PI_INDEFINITE_TERMINAL_SEARCH: emptyApps }, "--dry-run");
  assert.equal(dryNone.status, 0, dryNone.stderr);
  assert.ok(dryNone.stdout.includes("no supported terminal found"), dryNone.stdout);
  const liveNone = runRemind({ PI_INDEFINITE_TERMINAL_SEARCH: emptyApps });
  assert.equal(liveNone.status, 1);
  assert.ok(liveNone.stderr.includes("no supported terminal found"), liveNone.stderr);

  // 4. PI_INDEFINITE_TERMINAL=off prints manual scripts with no "would open" line, exit 0.
  const off = runRemind({ PI_INDEFINITE_TERMINAL: "off" });
  assert.equal(off.status, 0, off.stderr);
  assert.ok(off.stdout.includes(`--resume ${ONE}`), off.stdout);
  assert.ok(!off.stdout.includes("would open"), off.stdout);

  // 5. Unknown capability -> exit 1 with hint.
  const bogus = runRemind({ PI_INDEFINITE_TERMINAL: "bogus" }, "--dry-run");
  assert.equal(bogus.status, 1);
  assert.ok(bogus.stderr.includes('unknown PI_INDEFINITE_TERMINAL="bogus"'), bogus.stderr);

  // 6. --help exits 0 with usage, and prefix matching selects unique session (and rejects ambiguous).
  const help = runRemind({}, "--help");
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.stdout.includes("PI_INDEFINITE_TERMINAL"), help.stdout);

  const prefixList = join(dir, "prefix-remembered.json");
  writeFileSync(prefixList, JSON.stringify({ sessions: [
    { id: ONE, cwd: dir, file: "", title: "One", since: "" },
    { id: TWO, cwd: dir, file: "", title: "Two", since: "" },
  ] }));
  const prefOne = runRemind({ PI_INDEFINITE_REMEMBERED: prefixList, PI_INDEFINITE_TERMINAL: "off" }, ONE.slice(0, 8));
  assert.equal(prefOne.status, 0, prefOne.stderr);
  assert.ok(prefOne.stdout.includes(`--resume ${ONE}`) && !prefOne.stdout.includes(TWO), prefOne.stdout);
  const ambigList = join(dir, "ambig-remembered.json");
  writeFileSync(ambigList, JSON.stringify({ sessions: [
    { id: ONE, cwd: dir, file: "", title: "One", since: "" },
    { id: ONE.replace("1111", "9999"), cwd: dir, file: "", title: "One-b", since: "" },
  ] }));
  const ambig = runRemind({ PI_INDEFINITE_REMEMBERED: ambigList, PI_INDEFINITE_TERMINAL: "off" }, ONE.slice(0, 8));
  assert.equal(ambig.status, 1);
  assert.ok(ambig.stderr.includes("ambiguous"), ambig.stderr);

  // 6b. `all` opens every remembered session; mixing a valid id and an unknown id fails instead of silently dropping.
  const allCmd = runRemind({ PI_INDEFINITE_REMEMBERED: prefixList, PI_INDEFINITE_TERMINAL: "off" }, "all");
  assert.equal(allCmd.status, 0, allCmd.stderr);
  assert.ok(allCmd.stdout.includes(`--resume ${ONE}`) && allCmd.stdout.includes(`--resume ${TWO}`), allCmd.stdout);

  const mixedBad = runRemind({ PI_INDEFINITE_REMEMBERED: prefixList, PI_INDEFINITE_TERMINAL: "off" }, ONE, "01999999");
  assert.equal(mixedBad.status, 1);
  assert.ok(mixedBad.stderr.includes("not remembered: 01999999"), mixedBad.stderr);

  // 6c. Already-open sessions are skipped (never fork an open transcript), unless --force is passed.
  const skipOne = runRemind({
    PI_INDEFINITE_REMEMBERED: prefixList,
    PI_INDEFINITE_TERMINAL: "off",
    PI_INDEFINITE_OPEN_SESSIONS: ONE,
  });
  assert.equal(skipOne.status, 0, skipOne.stderr);
  assert.ok(!skipOne.stdout.includes(`--resume ${ONE}`) && skipOne.stdout.includes(`--resume ${TWO}`), skipOne.stdout);

  const skipAll = runRemind({
    PI_INDEFINITE_REMEMBERED: prefixList,
    PI_INDEFINITE_TERMINAL: "off",
    PI_INDEFINITE_OPEN_SESSIONS: `${ONE},${TWO}`,
  });
  assert.equal(skipAll.status, 0, skipAll.stderr);
  assert.ok(skipAll.stdout.includes("already open, left alone"), skipAll.stdout);

  const forcedOpen = runRemind({
    PI_INDEFINITE_REMEMBERED: prefixList,
    PI_INDEFINITE_TERMINAL: "off",
    PI_INDEFINITE_OPEN_SESSIONS: `${ONE},${TWO}`,
  }, "--force");
  assert.equal(forcedOpen.status, 0, forcedOpen.stderr);
  assert.ok(forcedOpen.stdout.includes(`--resume ${ONE}`) && forcedOpen.stdout.includes(`--resume ${TWO}`), forcedOpen.stdout);

  // 6d. Non-POSIX interactive SHELL (e.g. fish) keeps POSIX shebang while exec-ing user shell.
  const fakeFish = join(dir, "fish");
  writeFileSync(fakeFish, "#!/bin/sh\n");
  chmodSync(fakeFish, 0o755);
  const fishRun = runRemind({
    PI_INDEFINITE_REMEMBERED: list,
    PI_INDEFINITE_TERMINAL: "off",
    SHELL: fakeFish,
  });
  assert.equal(fishRun.status, 0, fishRun.stderr);
  assert.ok(fishRun.stdout.includes("#!/bin/zsh -l") || fishRun.stdout.includes("#!/bin/bash -l") || fishRun.stdout.includes("#!/bin/sh -l"), fishRun.stdout);
  assert.ok(fishRun.stdout.includes(`exec ${fakeFish} -l -i`), fishRun.stdout);

  // 7. CLI terminal launches detached without blocking for foreground terminals, and surfaces immediate exit errors.
  const fakeTermDir = join(dir, "fake-term");
  mkdirSync(fakeTermDir, { recursive: true });
  const launchedLog = join(fakeTermDir, "launched.log");
  const fakeStay = join(fakeTermDir, "fake-xterm");
  writeFileSync(fakeStay, `#!/bin/sh\necho "$@" >> ${JSON.stringify(launchedLog)}\n/bin/sleep 1.5\n`);
  chmodSync(fakeStay, 0o755);
  const t0 = Date.now();
  const detached = runRemind({
    PI_INDEFINITE_REMEMBERED: prefixList,
    PI_INDEFINITE_TERMINAL: "xterm",
    PI_INDEFINITE_TERMINAL_APP: fakeStay,
  });
  const elapsed = Date.now() - t0;
  assert.equal(detached.status, 0, detached.stderr);
  assert.ok(elapsed < 1500, `detached CLI terminal must not block for two 1.5s windows (took ${elapsed}ms)`);
  // Detached children may still be finishing their first `echo` right as remind.mjs returns.
  let lines = [];
  const waitUntil = Date.now() + 1000;
  while (Date.now() < waitUntil) {
    if (existsSync(launchedLog)) {
      lines = readFileSync(launchedLog, "utf8").trim().split("\n").filter(Boolean);
      if (lines.length >= 2) break;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  assert.equal(lines.length, 2, `must launch both windows, got ${lines.length}`);

  const failBin = existsSync("/usr/bin/false") ? "/usr/bin/false" : "/bin/false";
  const failed = runRemind({
    PI_INDEFINITE_REMEMBERED: list,
    PI_INDEFINITE_TERMINAL: "xterm",
    PI_INDEFINITE_TERMINAL_APP: failBin,
  });
  assert.equal(failed.status, 1, "immediate non-zero CLI terminal exit must fail remind.mjs");
  assert.ok(failed.stderr.includes("could not open"), failed.stderr);
});

test("setup.sh installs idempotently from scratch, wires ~/.zshenv, and respects flags", () => {
  const setupScript = join(PROJECT, "setup.sh");
  const syntax = spawnSync("bash", ["-n", setupScript], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);

  const help = spawnSync("bash", [setupScript, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.stdout.includes("--check") && help.stdout.includes("--dry-run") && help.stdout.includes("--no-shell-rc"), help.stdout);

  // Create a fake bin dir with `omp` and `node` shims so --check passes independently of host omp.
  const binDir = mkdtempSync(join(tmpdir(), "indef-setup-bin-"));
  const fakeOmp = join(binDir, "omp");
  writeFileSync(fakeOmp, "#!/bin/sh\necho 'omp 0.0.0-test'\n");
  chmodSync(fakeOmp, 0o755);
  const basePath = `${binDir}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`;

  const runSetup = (home, args, extraEnv = {}) => spawnSync("bash", [setupScript, ...args], {
    encoding: "utf8",
    env: { HOME: home, PATH: basePath, SHELL: "/bin/zsh", ...extraEnv },
  });

  // 1. --dry-run must not create any files in a fresh HOME.
  const dryHome = mkdtempSync(join(tmpdir(), "indef-setup-dry-"));
  const dry = runSetup(dryHome, ["--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(dry.stdout.includes("Dry run complete") && !dry.stdout.includes("Setup complete!"), dry.stdout);
  assert.equal(existsSync(join(dryHome, ".omp")), false, "--dry-run must not create ~/.omp");
  assert.equal(existsSync(join(dryHome, ".zshenv")), false, "--dry-run must not create ~/.zshenv");

  // 2. Fresh HOME install + idempotency + --check + live zsh `omp remind --dry-run`.
  const freshHome = mkdtempSync(join(tmpdir(), "indef-setup-fresh-"));
  const first = runSetup(freshHome, ["--skip-verify"]);
  assert.equal(first.status, 0, first.stderr);
  const extLink = join(freshHome, ".omp/agent/extensions/indefinite.ts");
  assert.equal(readlinkSync(extLink), join(PROJECT, "indefinite.ts"));
  const zshenv = readFileSync(join(freshHome, ".zshenv"), "utf8");
  assert.ok(zshenv.includes("# >>> indef >>>") && zshenv.includes("# <<< indef <<<"), zshenv);

  // Second run must be idempotent (exact same ~/.zshenv content).
  const second = runSetup(freshHome, ["--skip-verify"]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readFileSync(join(freshHome, ".zshenv"), "utf8"), zshenv);

  // --check passes on configured HOME.
  const check = runSetup(freshHome, ["--check"]);
  assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);

  // Non-interactive `zsh -c 'omp remind --dry-run'` resolves remind.mjs via ~/.zshenv.
  if (existsSync("/bin/zsh")) {
    const remembered = join(freshHome, "remembered.json");
    writeFileSync(remembered, JSON.stringify({ sessions: [{ id: ONE, cwd: freshHome, file: "", title: "Fresh", since: "" }] }));
    const zshRes = spawnSync("/bin/zsh", ["-c", "omp remind --dry-run"], {
      encoding: "utf8",
      env: {
        HOME: freshHome,
        PATH: basePath,
        PI_INDEFINITE_REMEMBERED: remembered,
        PI_INDEFINITE_OMP_BIN: fakeOmp,
        PI_INDEFINITE_TERMINAL: "off",
        PI_INDEFINITE_OPEN_SESSIONS: "",
      },
    });
    assert.equal(zshRes.status, 0, `${zshRes.stdout}\n${zshRes.stderr}`);
    assert.ok(zshRes.stdout.includes(`--resume ${ONE}`), zshRes.stdout);

    // Bare `omp` with 0 args must not fail under `set -u` (`nounset`).
    const nounsetRes = spawnSync("/bin/zsh", ["-u", "-c", "omp"], {
      encoding: "utf8",
      env: { HOME: freshHome, PATH: basePath },
    });
    assert.equal(nounsetRes.status, 0, `${nounsetRes.stdout}\n${nounsetRes.stderr}`);
    assert.ok(nounsetRes.stdout.includes("omp 0.0.0-test"), nounsetRes.stdout);
  }

  // 3. --no-shell-rc links extension without creating ~/.zshenv and prints the snippet.
  const noRcHome = mkdtempSync(join(tmpdir(), "indef-setup-norc-"));
  const noRc = runSetup(noRcHome, ["--no-shell-rc", "--skip-verify"]);
  assert.equal(noRc.status, 0, noRc.stderr);
  assert.ok(noRc.stdout.includes("# >>> indef >>>"), "--no-shell-rc must print the shell snippet");
  assert.equal(readlinkSync(join(noRcHome, ".omp/agent/extensions/indefinite.ts")), join(PROJECT, "indefinite.ts"));
  assert.equal(existsSync(join(noRcHome, ".zshenv")), false);

  // 4. Existing manual remind.mjs wrapper is preserved without appending a duplicate managed block.
  const manualHome = mkdtempSync(join(tmpdir(), "indef-setup-manual-"));
  const manualRc = 'omp() { [ "$1" = remind ] && { shift; node /custom/remind.mjs "$@"; } || command omp "$@"; }\n';
  writeFileSync(join(manualHome, ".zshenv"), manualRc);
  const manual = runSetup(manualHome, ["--skip-verify"]);
  assert.equal(manual.status, 0, manual.stderr);
  assert.equal(readFileSync(join(manualHome, ".zshenv"), "utf8"), manualRc);

  // 5. Regular file at extension target refuses overwrite without --force, succeeds with --force.
  const conflictHome = mkdtempSync(join(tmpdir(), "indef-setup-conflict-"));
  mkdirSync(join(conflictHome, ".omp/agent/extensions"), { recursive: true });
  writeFileSync(join(conflictHome, ".omp/agent/extensions/indefinite.ts"), "// custom\n");
  const blocked = runSetup(conflictHome, ["--no-shell-rc", "--skip-verify"]);
  assert.notEqual(blocked.status, 0, "regular file must block without --force");
  const forced = runSetup(conflictHome, ["--no-shell-rc", "--skip-verify", "--force"]);
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(readlinkSync(join(conflictHome, ".omp/agent/extensions/indefinite.ts")), join(PROJECT, "indefinite.ts"));

  // 6. Blank HOME without `node` on PATH still links extension and installs ~/.zshenv via pure bash/awk.
  const noNodeHome = mkdtempSync(join(tmpdir(), "indef-setup-nonode-"));
  const noNode = runSetup(noNodeHome, [], { PATH: `${binDir}:/usr/bin:/bin` });
  assert.equal(noNode.status, 0, noNode.stderr);
  assert.equal(readlinkSync(join(noNodeHome, ".omp/agent/extensions/indefinite.ts")), join(PROJECT, "indefinite.ts"));
  assert.ok(readFileSync(join(noNodeHome, ".zshenv"), "utf8").includes("# >>> indef >>>"));
  if (existsSync("/bin/zsh")) {
    const missingNodeRemind = spawnSync("/bin/zsh", ["-u", "-c", "omp remind --dry-run"], {
      encoding: "utf8",
      env: { HOME: noNodeHome, PATH: `${binDir}:/usr/bin:/bin` },
    });
    assert.equal(missingNodeRemind.status, 1);
    assert.ok(missingNodeRemind.stderr.includes("node is required"), missingNodeRemind.stderr);
  }

  // 7. Blank install from a checkout path containing spaces works end-to-end.
  const spacedRepo = join(mkdtempSync(join(tmpdir(), "indef-spaced-")), "my indef repo");
  mkdirSync(spacedRepo, { recursive: true });
  for (const name of ["setup.sh", "indefinite.ts", "remind.mjs"]) {
    writeFileSync(join(spacedRepo, name), readFileSync(join(PROJECT, name)));
  }
  chmodSync(join(spacedRepo, "setup.sh"), 0o755);
  chmodSync(join(spacedRepo, "remind.mjs"), 0o755);
  const spacedHome = mkdtempSync(join(tmpdir(), "indef-spaced-home-"));
  const spacedInstall = spawnSync("bash", [join(spacedRepo, "setup.sh"), "--skip-verify"], {
    encoding: "utf8",
    env: { HOME: spacedHome, PATH: basePath, SHELL: "/bin/zsh" },
  });
  assert.equal(spacedInstall.status, 0, spacedInstall.stderr);
  assert.equal(readlinkSync(join(spacedHome, ".omp/agent/extensions/indefinite.ts")), join(spacedRepo, "indefinite.ts"));
  if (existsSync("/bin/zsh")) {
    const remembered = join(spacedHome, "remembered.json");
    writeFileSync(remembered, JSON.stringify({ sessions: [{ id: ONE, cwd: spacedHome, file: "", title: "Spaced", since: "" }] }));
    const spacedRemind = spawnSync("/bin/zsh", ["-u", "-c", "omp remind --dry-run"], {
      encoding: "utf8",
      env: {
        HOME: spacedHome,
        PATH: basePath,
        PI_INDEFINITE_REMEMBERED: remembered,
        PI_INDEFINITE_OMP_BIN: fakeOmp,
        PI_INDEFINITE_TERMINAL: "off",
        PI_INDEFINITE_OPEN_SESSIONS: "",
      },
    });
    assert.equal(spacedRemind.status, 0, `${spacedRemind.stdout}\n${spacedRemind.stderr}`);
    assert.ok(spacedRemind.stdout.includes(`--resume ${ONE}`), spacedRemind.stdout);
  }

  // 8. Blank bash HOME wires ~/.bashrc (and warns about ~/.bash_profile on macOS).
  const bashHome = mkdtempSync(join(tmpdir(), "indef-setup-bash-"));
  const bashInstall = runSetup(bashHome, ["--skip-verify"], { SHELL: "/bin/bash" });
  assert.equal(bashInstall.status, 0, bashInstall.stderr);
  assert.ok(readFileSync(join(bashHome, ".bashrc"), "utf8").includes("# >>> indef >>>"));
  if (process.platform === "darwin") {
    assert.ok(bashInstall.stderr.includes(".bash_profile"), bashInstall.stderr);
  }
});

test("/indef status disarms expired hours timer and /indef notify tolerates missing ctx.isIdle", async (t) => {
  sandbox();
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    const session = host({ sessionId: SELF });
    await session.start();
    await session.run("hours 1");
    fakeNow += 2 * 3_600_000;
    await session.run("status");
    const statusMsg = session.notices.at(-1).message;
    assert.ok(statusMsg.includes("Indefinite: off"), statusMsg);
    assert.ok(statusMsg.includes("last off: timer expired"), statusMsg);
    assert.ok(!statusMsg.includes(" left"), statusMsg);
  } finally {
    Date.now = realNow;
  }

  const room = await mesh(t);
  const session2 = host({ sessionId: SELF });
  delete session2.ctx.isIdle;
  await session2.start();
  await session2.run(`notify ${ONE}`);
  assert.equal(room.sent.length, 1);
  assert.equal(session2.notices.at(-1).level, "info");
});


