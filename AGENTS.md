# Working on `/indef`

One OMP extension: `indefinite.ts`, loaded through `~/.omp/agent/extensions/indefinite.ts` (symlinked here). `remind.mjs` is the cross-terminal launcher used by `/indef remind` and `omp remind`.

## Boundary

`/indef` is a standalone OMP extension that owns only continuation loop state, completion plans, path scope, autonomous no-questions mode, cross-session wakeups (`/indef notify`), and remembered session reopening. Do not couple it to external projects, proxies, or project-specific state files.

## The gate

```sh
node --experimental-strip-types --test indefinite.test.mjs
node --check remind.mjs
```

Offline only: no network, no real terminals opened, no real `~/.omp` state. `pi.exec` and filesystem/process interactions are stubbed/isolated by the test harness. Any change to arm/stop, hours, plan, scope, no-questions, notify, remembered sessions, remind/forget, `/indef do`, `/indef then`, or continuation behavior needs a failing-then-passing test.

## Rules

- **One extension.** Only `indefinite.ts` is an OMP extension entry. Keep `remind.mjs` a single dependency-free executable script.
- **State is local/isolated.** State lives under `$HOME/.omp/agent/indefinite/` or env overrides (`PI_INDEFINITE_DIR`, `PI_INDEFINITE_EXIT_LOG`, `PI_INDEFINITE_REMEMBERED`, `PI_INDEFINITE_SESSIONS`, `PI_INDEFINITE_PLAN_CHECK_TIMEOUT_MS`, `PI_INDEFINITE_PLAN_RECHECK_MS`, `PI_INDEFINITE_TERMINAL`, `PI_INDEFINITE_TERMINAL_APP`, `PI_INDEFINITE_TERMINAL_SEARCH`, `PI_INDEFINITE_OMP_BIN`). Tests must isolate state.
- **Continuations are OMP-native.** Keep continuation delivery consistent (`deliverAs: "nextTurn"`, `triggerTurn: true`, `attribution: "agent"`): silent where intended, visible only when escalation/reminder must be seen.
- **Remembered sessions are operator-owned.** No expiry/pruning. Lock `remembered.json` for writes; tolerate stale lock takeover. `remember`/`remind`/`forget` completions must have non-empty values and whole-argument values.
- **Graceful host evolution.** Keep load-time `pi` API calls guarded so a renamed optional host method never prevents `/indef` from loading.

## Real checks

The automated suite is offline. Manual checks that touch real terminals/sessions must use throwaway state (`PI_INDEFINITE_REMEMBERED`, private dirs) and never affect operator sessions/windows unexpectedly.
