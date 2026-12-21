#!/usr/bin/env node
// Open a terminal window per remembered session, skipping any session already open.
//
//   node remind.mjs              every remembered session not already open
//   node remind.mjs all          same as bare remind
//   node remind.mjs <id>...      only these (full id or unique 8+ char prefix)
//   node remind.mjs --dry-run    print the command lines, open nothing
//   node remind.mjs --force      do not skip sessions that are already open
//
// `/indef remind` and the `omp remind` shell function both run this file, so "come back to
// these sessions" is one implementation whichever way it is asked for. `omp remind` is typed
// in a plain shell with no omp session in it, which is why this is a script and not a line
// of the extension.
//
// The list is `$HOME/.omp/agent/indefinite/remembered.json` (override with
// PI_INDEFINITE_REMEMBERED), written by `/indef remember`. Nothing is interpreted here: ids
// are only matched against that file and every other argument is an error.
//
// Terminal selection (no silent fallback once an explicit choice fails):
//   PI_INDEFINITE_TERMINAL        auto (default) | ghostty | iterm | terminal | kitty |
//                                 wezterm | alacritty | gnome-terminal | konsole |
//                                 x-terminal-emulator | xterm | off
//   PI_INDEFINITE_TERMINAL_APP    explicit .app bundle path or CLI command
//   PI_INDEFINITE_TERMINAL_SEARCH colon-separated app search roots (overrides macOS defaults)
//   PI_INDEFINITE_OMP_BIN         explicit omp binary path
//   PI_INDEFINITE_OPEN_SESSIONS   optional comma-separated open session ids (skips ps/lsof)

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";

const stateDir = process.env.PI_INDEFINITE_DIR?.trim()
  || join(process.env.HOME ?? homedir(), ".omp/agent/indefinite");
const file = process.env.PI_INDEFINITE_REMEMBERED?.trim()
  || join(stateDir, "remembered.json");

// A session id is what omp itself calls a session: hex and dashes. Anything else is refused
// rather than passed to a shell or pasted into a command line.
const SAFE_ID = /^[0-9a-fA-F-]{8,}$/;

const argv = process.argv.slice(2);
if (argv.includes("-h") || argv.includes("--help")) {
  console.log([
    "Usage: node remind.mjs [--dry-run] [--force] [all | session-id ...]",
    "       omp remind [--dry-run] [--force] [all | session-id ...]",
    "",
    "Open one terminal window per remembered OMP session, skipping any already open.",
    "",
    "Options:",
    "  --dry-run   Print generated launch scripts without opening terminals",
    "  --force     Open even if a session is already running in another OMP window",
    "  -h, --help  Show this help message",
    "",
    "Environment:",
    "  PI_INDEFINITE_TERMINAL        auto (default) | ghostty | iterm | terminal | kitty |",
    "                                wezterm | alacritty | gnome-terminal | konsole |",
    "                                x-terminal-emulator | xterm | off",
    "  PI_INDEFINITE_TERMINAL_APP    Explicit .app bundle path or CLI binary",
    "  PI_INDEFINITE_TERMINAL_SEARCH Colon-separated macOS app search roots",
    "  PI_INDEFINITE_OMP_BIN         Explicit path to the omp binary",
    "  PI_INDEFINITE_REMEMBERED      Override remembered.json path",
  ].join("\n"));
  process.exit(0);
}
const dryRun = argv.includes("--dry-run");
const forceOpen = argv.includes("--force");
const positional = argv.filter((arg) => arg !== "--dry-run" && arg !== "--force");
const wantAll = positional.some((arg) => arg.toLowerCase() === "all");
const wanted = positional.filter((arg) => arg.toLowerCase() !== "all");
if (wanted.some((arg) => !SAFE_ID.test(arg))) {
  console.error("usage: node remind.mjs [--dry-run] [--force] [all | session id ...]");
  process.exit(2);
}

let sessions = [];
try {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  sessions = Array.isArray(raw) ? raw : Array.isArray(raw?.sessions) ? raw.sessions : [];
} catch (error) {
  if (error?.code === "ENOENT") {
    console.error(`no remembered sessions yet (${file} not found) — run /indef remember inside OMP first`);
  } else {
    console.error(`could not read remembered sessions from ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exit(1);
}

function selectSessions(all, ids, includeAll) {
  if (ids.length === 0) return all;
  const picked = [];
  const seen = new Set();
  const missing = [];
  for (const rawId of ids) {
    const needle = rawId.toLowerCase();
    const exact = all.filter((s) => typeof s?.id === "string" && s.id.toLowerCase() === needle);
    const matches = exact.length > 0
      ? exact
      : all.filter((s) => typeof s?.id === "string" && s.id.toLowerCase().startsWith(needle));
    if (matches.length > 1) {
      console.error(`ambiguous session id "${rawId}" — matches ${matches.map((s) => s.id).join(", ")}`);
      process.exit(1);
    }
    if (matches.length === 0) {
      missing.push(rawId);
      continue;
    }
    if (!seen.has(matches[0].id)) {
      seen.add(matches[0].id);
      picked.push(matches[0]);
    }
  }
  if (missing.length > 0) {
    console.error(picked.length === 0
      ? `none of ${missing.join(", ")} is remembered`
      : `not remembered: ${missing.join(", ")}`);
    process.exit(1);
  }
  return includeAll ? all : picked;
}

const selected = selectSessions(sessions, wanted, wantAll);
if (selected.length === 0) {
  console.error("nothing is remembered — /indef remember adds the session you are in");
  process.exit(1);
}

const POSIX_SHELLS = new Set(["zsh", "bash", "sh", "dash", "ksh"]);

// POSIX-compatible shell for running generated `.command` scripts and resolving `omp`
// (so users whose interactive login `$SHELL` is fish/nu still get valid POSIX execution).
function posixShell() {
  const named = process.env.SHELL?.trim();
  if (named && existsSync(named) && POSIX_SHELLS.has(basename(named))) return named;
  if (existsSync("/bin/zsh")) return "/bin/zsh";
  if (existsSync("/bin/bash")) return "/bin/bash";
  return "/bin/sh";
}

function interactiveShell() {
  const named = process.env.SHELL?.trim();
  if (named && existsSync(named)) return named;
  return posixShell();
}

// Detect sessions currently open in running `omp` processes so `omp remind` never opens a
// duplicate window that forks an active transcript.
function openSessionIds() {
  if (forceOpen) return new Set();
  const override = process.env.PI_INDEFINITE_OPEN_SESSIONS;
  if (override !== undefined) {
    return new Set(override.split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean));
  }
  // When PATH is intentionally cleared (offline unit tests), do not probe host processes.
  if (!process.env.PATH) return new Set();
  const psBin = findInPath("ps") || (isExecutable("/bin/ps") ? "/bin/ps" : "");
  const lsofBin = findInPath("lsof") || (isExecutable("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "");
  if (!psBin || !lsofBin) return new Set();
  const ps = spawnSync(psBin, ["-ax", "-o", "pid=", "-o", "command="], { encoding: "utf8", timeout: 5_000 });
  const pids = [];
  for (const line of (ps.stdout ?? "").split("\n")) {
    const entry = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!entry) continue;
    if (!/(^|\/)omp(\s|$)/.test(entry[2])) continue;
    if (entry[2].includes("__omp_worker")) continue;
    pids.push(entry[1]);
  }
  if (pids.length === 0) return new Set();
  const lsofArgs = ["-Fpn"];
  for (const pid of pids) lsofArgs.push("-p", pid);
  const lsof = spawnSync(lsofBin, lsofArgs, { encoding: "utf8", timeout: 5_000 });
  const open = new Set();
  let pid = "";
  for (const line of (lsof.stdout ?? "").split("\n")) {
    if (line.startsWith("p")) { pid = line.slice(1); continue; }
    if (!line.startsWith("n") || !pid) continue;
    const p = line.slice(1);
    const sessionsIdx = p.indexOf("/sessions/");
    if (p.endsWith(".jsonl") && sessionsIdx >= 0) {
      if (p.slice(sessionsIdx + "/sessions/".length).split("/").length === 2) {
        const base = basename(p);
        const id = base.slice(base.lastIndexOf("_") + 1, base.length - ".jsonl".length).toLowerCase();
        if (SAFE_ID.test(id)) open.add(id);
      }
    } else if (p.endsWith(".lock") && p.includes("/session-owners/")) {
      const id = basename(p).replace(/\.lock$/, "").toLowerCase();
      if (SAFE_ID.test(id)) open.add(id);
    }
  }
  return open;
}

// `omp` is resolved here, not left as a bare name: GUI terminals launched by LaunchServices
// or AppleScript start with a minimal environment rather than the caller's PATH. `whence -p`
// (zsh) and `type -P` (bash) bypass the `omp remind` shell function in ~/.zshenv / ~/.bashrc.
function ompBinary() {
  const override = process.env.PI_INDEFINITE_OMP_BIN?.trim();
  if (override) return override;
  const found = spawnSync(posixShell(),
    ["-lc", "whence -p omp 2>/dev/null || type -P omp 2>/dev/null || command -v omp"],
    { encoding: "utf8" });
  const candidate = found.stdout?.trim() || "";
  if (candidate && candidate.includes("/")) return candidate;
  return findInPath("omp") || "omp";
}

// One window per session in the running terminal app (no `open -na` duplicate dock icons).
// Each session runs a generated `.command` script with `#!<shell> -l` so login shells set
// PATH and read profile files consistently across every terminal backend.
const GHOSTTY_WINDOW_SCRIPT = `on run argv
  tell application "Ghostty"
    repeat with i from 1 to (count of argv)
      set w to new window
      set t to focused terminal of selected tab of w
      input text ("exec " & quoted form of (item i of argv)) to t
      send key "enter" to t
    end repeat
  end tell
  return (count of argv) as text
end run`;

const ITERM_WINDOW_SCRIPT = `on run argv
  tell application id "com.googlecode.iterm2"
    repeat with i from 1 to (count of argv)
      set w to (create window with default profile)
      tell current session of w
        write text ("exec " & quoted form of (item i of argv))
      end tell
    end repeat
  end tell
  return (count of argv) as text
end run`;

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;
function shellQuote(part) {
  const text = String(part);
  return SAFE_WORD.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

const IS_MACOS = process.platform === "darwin";

const CAPABILITIES = {
  ghostty: IS_MACOS
    ? { id: "ghostty", name: "Ghostty", kind: "applescript-ghostty", appNames: ["Ghostty.app"] }
    : { id: "ghostty", name: "Ghostty", kind: "cli", bin: "ghostty", prefix: ["-e"] },
  iterm: { id: "iterm", name: "iTerm2", kind: "applescript-iterm", macosOnly: true, appNames: ["iTerm.app", "iTerm2.app"] },
  terminal: { id: "terminal", name: "Terminal", kind: "open-command", macosOnly: true, bundleId: "com.apple.Terminal", appNames: ["Terminal.app"] },
  kitty: { id: "kitty", name: "kitty", kind: "cli", bin: "kitty", prefix: ["--single-instance"], appBin: "kitty.app/Contents/MacOS/kitty" },
  wezterm: { id: "wezterm", name: "WezTerm", kind: "cli", bin: "wezterm", prefix: ["start", "--new-window", "--"], appBin: "WezTerm.app/Contents/MacOS/wezterm" },
  alacritty: { id: "alacritty", name: "Alacritty", kind: "cli", bin: "alacritty", prefix: ["-e"], appBin: "Alacritty.app/Contents/MacOS/alacritty" },
  "gnome-terminal": { id: "gnome-terminal", name: "GNOME Terminal", kind: "cli", bin: "gnome-terminal", prefix: ["--window", "--"] },
  konsole: { id: "konsole", name: "Konsole", kind: "cli", bin: "konsole", prefix: ["--new-window", "-e"] },
  "x-terminal-emulator": { id: "x-terminal-emulator", name: "x-terminal-emulator", kind: "cli", bin: "x-terminal-emulator", prefix: ["-e"] },
  xterm: { id: "xterm", name: "xterm", kind: "cli", bin: "xterm", prefix: ["-e"] },
};

const AUTO_ORDER_MACOS = ["ghostty", "iterm", "terminal", "kitty", "wezterm", "alacritty"];
const AUTO_ORDER_LINUX = ["ghostty", "kitty", "wezterm", "alacritty", "x-terminal-emulator", "gnome-terminal", "konsole", "xterm"];
const KNOWN_IDS = [...Object.keys(CAPABILITIES), "auto", "off"];

function searchRoots() {
  const raw = process.env.PI_INDEFINITE_TERMINAL_SEARCH;
  if (raw !== undefined) {
    return raw.split(":").map((s) => s.trim()).filter(Boolean);
  }
  const home = process.env.HOME ?? homedir();
  return [
    "/Applications",
    join(home, "Applications"),
    "/System/Applications/Utilities",
  ];
}

function isExecutable(candidate) {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(bin) {
  if (!bin) return "";
  if (bin.includes("/")) return isExecutable(bin) ? bin : "";
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = join(dir, bin);
    if (isExecutable(full)) return full;
  }
  return "";
}

function findApp(appNames, roots) {
  for (const root of roots) {
    for (const name of appNames) {
      const full = join(root, name);
      if (existsSync(full)) return full;
    }
  }
  return "";
}

function resolveCapability(cap, explicitApp, roots) {
  if (explicitApp) {
    if (cap.kind === "cli") {
      const target = explicitApp.includes("/") ? (isExecutable(explicitApp) ? explicitApp : "") : findInPath(explicitApp);
      return target ? { ...cap, target } : null;
    }
    return existsSync(explicitApp) ? { ...cap, target: explicitApp, customApp: true } : null;
  }
  if (cap.kind === "cli") {
    const fromPath = findInPath(cap.bin);
    if (fromPath) return { ...cap, target: fromPath };
    if (cap.appBin) {
      for (const root of roots) {
        const bundled = join(root, cap.appBin);
        if (isExecutable(bundled)) return { ...cap, target: bundled };
      }
    }
    return null;
  }
  const found = findApp(cap.appNames || [], roots);
  return found ? { ...cap, target: found, customApp: false } : null;
}

function resolveTerminal() {
  const requested = (process.env.PI_INDEFINITE_TERMINAL ?? "auto").trim().toLowerCase() || "auto";
  const explicitApp = (process.env.PI_INDEFINITE_TERMINAL_APP ?? "").trim();
  const roots = searchRoots();

  if (requested === "off") return { mode: "off" };

  if (requested !== "auto") {
    const cap = CAPABILITIES[requested];
    if (!cap) {
      return {
        mode: "error",
        message: `unknown PI_INDEFINITE_TERMINAL="${requested}" (expected ${KNOWN_IDS.join("|")})`,
      };
    }
    if (cap.macosOnly && !IS_MACOS) {
      return {
        mode: "error",
        message: `${cap.name} is only supported on macOS. Set PI_INDEFINITE_TERMINAL=${AUTO_ORDER_LINUX.join("|")}|off, or run these yourself:`,
      };
    }
    const resolved = resolveCapability(cap, explicitApp, roots);
    if (!resolved) {
      const detail = explicitApp
        ? `${explicitApp} does not exist or is not executable`
        : `${cap.name} was not found`;
      return {
        mode: "error",
        message: `${detail}. Set PI_INDEFINITE_TERMINAL or PI_INDEFINITE_TERMINAL_APP, or run these yourself:`,
      };
    }
    return { mode: "ready", terminal: resolved };
  }

  if (explicitApp) {
    if (process.platform === "darwin" && explicitApp.endsWith(".app")) {
      if (!existsSync(explicitApp)) {
        return {
          mode: "error",
          message: `${explicitApp} does not exist. Set PI_INDEFINITE_TERMINAL or PI_INDEFINITE_TERMINAL_APP, or run these yourself:`,
        };
      }
      const name = basename(explicitApp, ".app");
      const lower = name.toLowerCase();
      if (lower === "ghostty") {
        return { mode: "ready", terminal: { ...CAPABILITIES.ghostty, target: explicitApp, customApp: true } };
      }
      if (lower === "iterm" || lower === "iterm2") {
        return { mode: "ready", terminal: { ...CAPABILITIES.iterm, target: explicitApp, customApp: true } };
      }
      return {
        mode: "ready",
        terminal: { id: "custom", name, kind: "open-command", target: explicitApp, customApp: true },
      };
    }
    const bin = findInPath(explicitApp);
    if (!bin) {
      return {
        mode: "error",
        message: `${explicitApp} is not installed or not executable. Set PI_INDEFINITE_TERMINAL or PI_INDEFINITE_TERMINAL_APP, or run these yourself:`,
      };
    }
    return {
      mode: "ready",
      terminal: { id: "custom", name: basename(bin), kind: "cli", target: bin, prefix: ["-e"] },
    };
  }

  const order = process.platform === "darwin" ? AUTO_ORDER_MACOS : AUTO_ORDER_LINUX;
  for (const id of order) {
    const resolved = resolveCapability(CAPABILITIES[id], "", roots);
    if (resolved) return { mode: "ready", terminal: resolved };
  }
  const looked = order.map((id) => CAPABILITIES[id].name).join(", ");
  return {
    mode: "none",
    message: `no supported terminal found (looked for ${looked}). `
      + `Set PI_INDEFINITE_TERMINAL=${order.join("|")}|off or PI_INDEFINITE_TERMINAL_APP=/path/to/app, or run these yourself:`,
  };
}

const alreadyOpen = openSessionIds();
const chosen = selected.filter((session) => !alreadyOpen.has(String(session.id).toLowerCase()));
const skippedOpen = selected.length - chosen.length;
if (chosen.length === 0) {
  console.log(`All ${selected.length} session(s) are already open, left alone`);
  process.exit(0);
}

const omp = ompBinary();
const folder = (session) => (session.cwd && existsSync(session.cwd) ? session.cwd : "");

const scriptShell = posixShell();
const userShell = interactiveShell();
const runDir = join(dirname(file), "run");
const scriptFor = (session) => join(runDir, `${session.id}.command`);

const resume = (session) =>
  [omp, "--cwd", session.cwd || homedir(), "--resume", session.id].map(shellQuote).join(" ");

function scriptLines(session) {
  const dir = folder(session);
  return [
    ...(dir ? [`cd ${shellQuote(dir)}`] : []),
    resume(session),
    `exec ${shellQuote(userShell)} -l -i`,
  ];
}

function scriptText(session) {
  return [
    `#!${scriptShell} -l`,
    `# ${session.id} — opened by /indef remind`,
    `printf '%s\\n' ${shellQuote(`$ ${resume(session)}`)}`,
    ...scriptLines(session),
  ].join("\n");
}

function writeScript(session) {
  const script = scriptFor(session);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(script, `${scriptText(session)}\n`, { mode: 0o755 });
  return script;
}

function formatManualDump(list) {
  return list.map((session) => `  ${scriptFor(session)}\n`
    + scriptText(session).split("\n").map((line) => `    ${line}`).join("\n")).join("\n");
}

function runningApp(name) {
  const asked = spawnSync("/usr/bin/osascript", ["-e", `application "${name}" is running`],
    { encoding: "utf8" });
  return asked.stdout?.trim() === "true";
}

function frontApp() {
  const asn = spawnSync("/usr/bin/lsappinfo", ["front"], { encoding: "utf8" }).stdout?.trim();
  if (!asn) return "";
  const info = spawnSync("/usr/bin/lsappinfo", ["info", "-only", "bundleid", asn],
    { encoding: "utf8" }).stdout ?? "";
  return /"CFBundleIdentifier"\s*=\s*"([^"]+)"/.exec(info)?.[1] ?? "";
}

const resolution = resolveTerminal();

if (resolution.mode === "off") {
  console.log(formatManualDump(chosen));
  process.exit(0);
}

if (resolution.mode === "error") {
  console.error(`${resolution.message}\n${formatManualDump(chosen)}`);
  process.exit(1);
}

if (dryRun) {
  for (const session of chosen) {
    console.log(`window  ${scriptFor(session)}`);
    for (const line of scriptText(session).split("\n")) console.log(`        ${line}`);
  }
  if (resolution.mode === "none") {
    console.log(resolution.message);
    process.exit(0);
  }
  const { terminal } = resolution;
  const label = terminal.customApp ? `${terminal.name} (${shellQuote(terminal.target)})` : terminal.name;
  console.log(`${chosen.length} window(s) would open in ${label}`
    + (skippedOpen ? ` (${skippedOpen} already open, left alone)` : ""));
  process.exit(0);
}

if (resolution.mode === "none") {
  console.error(`${resolution.message}\n${formatManualDump(chosen)}`);
  process.exit(1);
}

const { terminal } = resolution;
const scripts = chosen.map(writeScript);

// CLI terminal emulators (alacritty, xterm, kitty cold-start, konsole, wezterm start) stay
// in the foreground for the window's lifetime. Spawn detached so multiple windows open right
// away without hanging, while still catching immediate launch errors / non-zero exits.
function launchCliWindow(target, args) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      // `stdio: "ignore"` avoids a broken pipe (SIGPIPE) when this launcher exits while the
      // detached terminal window stays alive.
      child = spawn(target, args, { detached: true, stdio: "ignore" });
    } catch (error) {
      finish({ ok: false, detail: error instanceof Error ? error.message : String(error) });
      return;
    }
    child.once("error", (error) => {
      finish({ ok: false, detail: error.message });
    });
    child.once("exit", (code, signal) => {
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, detail: `exited ${code ?? signal}` });
    });
    const timer = setTimeout(() => {
      child.unref();
      finish({ ok: true });
    }, 250);
  });
}

if (terminal.kind === "applescript-ghostty" || terminal.kind === "applescript-iterm") {
  const inFront = frontApp();
  let handed = 0;
  if (terminal.kind === "applescript-ghostty" && !runningApp("Ghostty")) {
    const result = spawnSync("open", ["-g", "-a", terminal.target, "--args", "-e", scripts[0]],
      { stdio: "ignore" });
    if (result.status !== 0) {
      console.error(`could not open ${chosen[0].id} in ${terminal.name}: open exited ${result.status ?? result.signal}`);
      process.exit(1);
    }
    handed = 1;
    // Wait briefly for Ghostty to finish cold-starting before sending AppleScript for windows 2..N.
    if (handed < scripts.length) {
      const waitUntil = Date.now() + 3_000;
      while (Date.now() < waitUntil && !runningApp("Ghostty")) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
  }
  if (handed < scripts.length) {
    const appleScript = terminal.kind === "applescript-ghostty" ? GHOSTTY_WINDOW_SCRIPT : ITERM_WINDOW_SCRIPT;
    const result = spawnSync("osascript", ["-e", appleScript, "--", ...scripts.slice(handed)],
      { encoding: "utf8" });
    if (result.status !== 0) {
      console.error(`${scripts.length - handed} window(s) could not open in ${terminal.name}: `
        + (result.stderr || result.stdout || "").trim().split("\n")[0]);
      process.exit(1);
    }
  }
  if (inFront) {
    const now = frontApp();
    if (now && now !== inFront) spawnSync("open", ["-b", inFront], { stdio: "ignore" });
  }
} else if (terminal.kind === "open-command") {
  // No `-n`: keep one running Terminal instance with a new window per session.
  for (let i = 0; i < scripts.length; i += 1) {
    const openArgs = !terminal.customApp && terminal.bundleId
      ? ["-b", terminal.bundleId, scripts[i]]
      : ["-a", terminal.target, scripts[i]];
    const result = spawnSync("open", openArgs, { encoding: "utf8" });
    if (result.status !== 0) {
      console.error(`could not open ${chosen[i].id} in ${terminal.name}: `
        + ((result.stderr || result.stdout || "").trim().split("\n")[0] || `open exited ${result.status ?? result.signal}`));
      process.exit(1);
    }
  }
} else if (terminal.kind === "cli") {
  for (let i = 0; i < scripts.length; i += 1) {
    const result = await launchCliWindow(terminal.target, [...(terminal.prefix || []), scripts[i]]);
    if (!result.ok) {
      console.error(`could not open ${chosen[i].id} in ${terminal.name}: ${result.detail}`);
      process.exit(1);
    }
  }
}

console.log(`${chosen.length} window(s) opened in ${terminal.name}`
  + (skippedOpen ? ` (${skippedOpen} already open, left alone)` : ""));
