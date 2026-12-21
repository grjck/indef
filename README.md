# `/indef` — an OMP extension

Zero-dependency [Oh My Pi (`omp`)](https://omp.sh) extension that keeps long-running agent sessions moving, enforces optional path boundaries, chains follow-up turns, wakes peer sessions, and reopens remembered sessions in new terminal windows.

Two runtime files — no `node_modules`, no build step:
- [`indefinite.ts`](indefinite.ts) — the OMP extension (adds `/indef`, `/remember`, `/forget`, and `--indefinite`).
- [`remind.mjs`](remind.mjs) — cross-terminal launcher used by `/indef remind` and `omp remind`.

## Quick start (from scratch)

```sh
git clone https://github.com/grjck/indef.git ~/Projects/indef
cd ~/Projects/indef
./setup.sh
```

`./setup.sh` checks prerequisites (`omp`, `node`), symlinks `~/.omp/agent/extensions/indefinite.ts`, installs the portable `omp remind` wrapper into `~/.zshenv` (and `~/.bashrc`), and runs the offline test suite. For full manual instructions, terminal options, and troubleshooting, see **[SETUP.md](SETUP.md)**.

## Commands & behaviours

- **Bare `/indef`** — toggles indefinite mode on/off (or launch with `omp --indefinite`). A turn that ends in prose instead of a tool call is continued with OMP's short hidden notice (238 chars); only if the model stays silent for 20 s does the full reminder follow. On macOS, if the network goes offline (`scutil -r`, 0 packets), `/indef` pauses cleanly without disarming, watches OS network changes (`scutil n.watch`), and auto-resumes when connectivity returns.
- **`/indef hours <N>`** — arms indefinite mode like a bare `/indef`, then disarms automatically after `N` hours.
- **`/indef plan <json|path>`** — arms indefinite mode with an immutable shell-verified completion plan (`{"checks":[{"id":"...","desc":"...","cmd":"..."}]}`). Exits automatically once every check passes in one evaluation.
- **`/indef do <message>`** — arms indefinite mode and records an operator fallback message to inject when stuck with no open TODOs and no armed plan.
- **`/indef then <message>`** — queues chained follow-up messages without arming indefinite mode. One queued message is pushed after each clean stop (`stopReason: "stop"`), in FIFO order. Any error, abort, truncation (`length`), tool call stop, pending user message, unfinished async job, offline state, or operator stop drops the entire queue. Bare `/indef then` inspects the pending queue.
  - Whenever `/indef do`, `/indef then`, or a completion plan injects a turn, an operator notice (`Indefinite <verb> → injecting next turn:`) displays the exact injected text.
- **`/indef scope <on|off|status|paths...>`** — orthogonal path allowlist (independent of armed mode). Defaults to the current workspace and `/tmp`. Blocks file tools outside approved roots and blocks uninspectable shell/delegation tools (`bash`, `eval`, `debug`, `task`, `lsp`) while active.
- **`/indef no-questions [on|off|status]`** — orthogonal autonomous mode (works even when `/indef` is off or under `PI_INDEFINITE_DISABLE=1`). Blocks `ask` and `propose` tool calls and injects a `<no-questions-mode>` directive via `before_agent_start`. Bare `/indef no-questions` toggles it.
- **`/indef notify <session_id>`** — sends a one-way wakeup to another open OMP session via the local OMP agent mesh (`task.crossInstance`). Accepts a full ID or unique 8+ character prefix. Sends immediately when idle; during a turn, waits for a clean stop without arming `/indef` or consuming `then`.
- **`/indef remember` / `remind` / `forget`** (plus one-word shortcuts **`/remember`** and **`/forget`**) — persist sessions you want to come back to in `~/.omp/agent/indefinite/remembered.json`.
  - `remember` remembers the current session; `remember <id>` remembers by ID/prefix; `remember all` (or `/remember`) remembers every currently open OMP session (including fresh windows that have not written a turn yet).
  - `forget` / `forget <id>` / `forget all` (or `/forget`) removes entries.
  - `remind` / `remind <id>` / `remind all` opens one terminal window per remembered session via [`remind.mjs`](remind.mjs), skipping any session already open so OMP never forks a transcript.

## Reopening sessions (`remind.mjs` & `omp remind`)

`/indef remind` and the shell command `omp remind` both run [`remind.mjs`](remind.mjs) (try `omp remind --help`, `omp remind --dry-run`, `omp remind all`, or `omp remind <id-or-prefix>`). Both skip sessions already running in another OMP window so a transcript is never forked (pass `--force` to override). Each session gets an executable script under `~/.omp/agent/indefinite/run/<id>.command` that `cd`s to the session's folder (if it still exists), runs `omp --cwd ... --resume <id>`, and `exec`s your login shell when OMP exits so the window stays open in that directory.

### Supported terminals

`remind.mjs` auto-detects installed terminals without subprocess probes (`PI_INDEFINITE_TERMINAL=auto`):
- **macOS:** Ghostty → iTerm2 → Terminal.app → kitty → WezTerm → Alacritty
- **Linux:** Ghostty → kitty → WezTerm → Alacritty → `x-terminal-emulator` → GNOME Terminal → Konsole → `xterm`

Override anytime with environment variables:

| Variable | Purpose |
|---|---|
| `PI_INDEFINITE_TERMINAL` | `auto` (default), `ghostty`, `iterm`, `terminal`, `kitty`, `wezterm`, `alacritty`, `gnome-terminal`, `konsole`, `x-terminal-emulator`, `xterm`, or `off` (print manual commands and exit 0) |
| `PI_INDEFINITE_TERMINAL_APP` | Explicit `.app` bundle path or CLI binary |
| `PI_INDEFINITE_TERMINAL_SEARCH` | Colon-separated app search roots (overrides macOS defaults) |
| `PI_INDEFINITE_OMP_BIN` | Explicit path to the `omp` binary |

`omp remind --dry-run` works even on machines with no supported terminal installed.

## Completions

`/indef ` lists its verbs (`status`, `do`, `then`, `plan`, `hours`, `scope`, `no-questions`, `notify`, `remember`, `remind`, `forget`). `remember ` lists both currently open and remembered sessions:

```text
all                    every session open right now
01a14653-1474-740b-…   my-app — Fix login session refresh · open now
aaaaaaaa-1111-2222-…   docs — Update API reference · remembered
```

`all` is offered only while nothing is typed after `remember`/`forget`/`remind`, and already-selected IDs are not suggested twice. `notify ` completes a single open session ID.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PI_INDEFINITE_DIR` | `~/.omp/agent/indefinite` | State directory (`remembered.json`, `exits.jsonl`, `run/`) |
| `PI_INDEFINITE_REMEMBERED` | `<state>/remembered.json` | Override remembered sessions file |
| `PI_INDEFINITE_EXIT_LOG` | `<state>/exits.jsonl` | Override exit diagnostic log |
| `PI_INDEFINITE_SESSIONS` | `~/.omp/agent/sessions` | Override OMP session discovery root |
| `PI_INDEFINITE_DISABLE` | unset | Set `1`/`true`/`yes` to keep headless resumes disarmed without erasing saved session mode |
| `PI_INDEFINITE_PLAN_CHECK_TIMEOUT_MS` | `30000` | Per-check shell timeout for `/indef plan` (falls back to `PI_PLAN_CHECK_TIMEOUT_MS`) |
| `PI_INDEFINITE_PLAN_RECHECK_MS` | `2000` | Recurring poll interval for `/indef plan` (falls back to `PI_PLAN_RECHECK_MS`) |
| `PI_INDEFINITE_TERMINAL*` | `auto` | Terminal selection overrides for `remind.mjs` (see table above) |
| `OMP_DAEMON_DIR` / `OMP_DAEMON_TCP` | OMP default | Daemon socket directory or loopback TCP address for `/indef notify` |

## Tests

```sh
node --experimental-strip-types --test indefinite.test.mjs
node --check remind.mjs
```

Offline only: zero network calls, zero real terminals opened, and all filesystem state isolated in temporary directories.

## License

[MIT](LICENSE)
