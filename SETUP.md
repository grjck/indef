# Installation & Setup Guide (`/indef`)

Complete from-scratch setup for the `/indef` OMP extension and `omp remind` multi-terminal launcher on macOS and Linux.

> **Quick path:** Run `./setup.sh` after cloning (or `./setup.sh --check` for a read-only preflight audit, `./setup.sh --dry-run` to preview every action). The sections below explain each step and how to customize or troubleshoot it.

---

## 1. Prerequisites

| Tool | Required for | Install |
|---|---|---|
| **OMP (Oh My Pi)** | Running the extension (`indefinite.ts` is loaded directly by OMP's embedded Bun runtime — no `node_modules` or build step) | macOS: `brew tap can1357/tap && brew install can1357/tap/omp` (see [omp.sh](https://omp.sh)) |
| **Node.js >= 22.6** | Running `/indef remind`, `omp remind`, and the offline test suite (`--experimental-strip-types`) | macOS: `brew install node` · Linux: NodeSource / package manager |

Verify both are on `PATH`:
```sh
omp --version
node --version
```

---

## 2. Automated Setup (`./setup.sh`)

```sh
git clone https://github.com/grjck/indef.git ~/Projects/indef
cd ~/Projects/indef
./setup.sh
```

Useful flags:
```sh
./setup.sh --check        # read-only preflight audit (changes nothing)
./setup.sh --dry-run      # print actions without writing files
./setup.sh --no-shell-rc  # skip editing ~/.zshenv / ~/.bashrc
./setup.sh --skip-verify  # skip running the offline test suite
./setup.sh --force        # replace a non-symlink file at ~/.omp/agent/extensions/indefinite.ts
```

---

## 3. Manual Setup (Step by Step)

### 3.1 Symlink the extension into OMP
OMP automatically loads every `.ts` / `.js` file in `~/.omp/agent/extensions/` — no entry in `~/.omp/agent/config.yml` and no `omp plugin install` is required.

Link **the file** (`indefinite.ts`), not the directory:

```sh
mkdir -p ~/.omp/agent/extensions
ln -sfn "$PWD/indefinite.ts" ~/.omp/agent/extensions/indefinite.ts
ls -la ~/.omp/agent/extensions/indefinite.ts
```

> **Why a symlink (never `cp`):** `indefinite.ts` locates `remind.mjs` next to its own canonical file path (`import.meta.url`). Copying `indefinite.ts` without `remind.mjs` breaks `/indef remind`.

### 3.2 Add the `omp remind` shell function
OMP extensions register slash commands (`/indef`, `/remember`, `/forget`), not CLI subcommands. To make `omp remind` work from any plain shell or script, add this function to **`~/.zshenv`** (not `~/.zshrc`) — and to `~/.bashrc` if you use bash:

```sh
# >>> indef >>>
omp() {
  if [ "${1-}" = remind ]; then
    shift
    local _indef_ext
    _indef_ext="$(readlink "$HOME/.omp/agent/extensions/indefinite.ts" 2>/dev/null || true)"
    if [ -n "$_indef_ext" ]; then
      case "$_indef_ext" in /*) ;; *) _indef_ext="$HOME/.omp/agent/extensions/$_indef_ext" ;; esac
      if command -v node >/dev/null 2>&1; then
        node "$(dirname "$_indef_ext")/remind.mjs" "$@"
      else
        echo "indef: node is required for \`omp remind\` (install Node >= 22)" >&2
        return 1
      fi
    else
      echo "indef: ~/.omp/agent/extensions/indefinite.ts is not linked; run setup.sh" >&2
      return 1
    fi
  else
    command omp "$@"
  fi
}
# <<< indef <<<
```

> **Why `~/.zshenv` instead of `~/.zshrc`:** `~/.zshrc` is loaded only by interactive shells. Putting `omp()` in `~/.zshenv` ensures `omp remind` also works from `zsh -c`, scripts, and subprocesses (otherwise `omp remind` launches a new OMP session with `"remind"` as a prompt). For **bash** on macOS, make sure `~/.bash_profile` sources `~/.bashrc` (`[ -f ~/.bashrc ] && . ~/.bashrc`) so login terminal windows load the function too. Because the function resolves the symlink dynamically, moving your checkout only requires re-running `./setup.sh`.

Reload your shell:
```sh
source ~/.zshenv   # or: source ~/.bashrc
```

---

## 4. Terminal Configuration (`remind.mjs`)

`remind.mjs` auto-detects an installed terminal (`PI_INDEFINITE_TERMINAL=auto`):
- **macOS:** Ghostty → iTerm2 → Terminal.app → kitty → WezTerm → Alacritty
- **Linux:** Ghostty → kitty → WezTerm → Alacritty → `x-terminal-emulator` → GNOME Terminal → Konsole → `xterm`

### Pinning a specific terminal
Add an export to `~/.zshenv` (or `~/.bashrc`) if you want to pin a terminal instead of using auto-detection:

```sh
export PI_INDEFINITE_TERMINAL=iterm          # or: ghostty, terminal, kitty, wezterm, alacritty, gnome-terminal, konsole, xterm, off
# Optional custom path (e.g. non-standard Applications folder):
export PI_INDEFINITE_TERMINAL_APP="/Applications/iTerm.app"
```

### Dry-run test (opens nothing)
```sh
PI_INDEFINITE_REMEMBERED=/tmp/sample-remembered.json \
  node -e 'require("fs").writeFileSync(process.env.PI_INDEFINITE_REMEMBERED, JSON.stringify({sessions:[{id:"01aaaaaa-1111-2222-3333-444444444444",cwd:process.cwd(),title:"demo"}]}))'
PI_INDEFINITE_REMEMBERED=/tmp/sample-remembered.json node remind.mjs --dry-run
rm -f /tmp/sample-remembered.json
```

---

## 5. First-Start Verification

1. **Preflight audit:**
   ```sh
   ./setup.sh --check
   ```
2. **Offline test suite:**
   ```sh
   node --experimental-strip-types --test indefinite.test.mjs
   node --check remind.mjs
   ```
3. **Verify OMP loads the extension:**
   Start (or restart) OMP in any project directory and run:
   ```text
   /indef status
   ```
   You should see `Indefinite: off · 0 continuation(s) · ...`.
4. **Verify `/indef notify` (optional):**
   `/indef notify <session_id>` uses OMP's local agent mesh daemon (`task.crossInstance: true` in OMP settings). If the daemon isn't running or cross-instance mesh is disabled, `/indef notify` reports a clean warning without affecting any other feature.

---

## 6. Platform Notes & Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `/indef` command not recognized in OMP | Running OMP session started before symlink was created, or extension blocked | Restart OMP and verify `ls -la ~/.omp/agent/extensions/indefinite.ts` and `omp config list \| grep disabledExtensions`. |
| `omp remind` starts a new chat with prompt `"remind"` | `omp()` function missing from `~/.zshenv` (or only in `~/.zshrc` during non-interactive run) | Run `./setup.sh` (without `--no-shell-rc`) and run `source ~/.zshenv`. |
| `remind.mjs` says `no supported terminal found` | None of the default terminals found in Applications / `PATH` | Set `PI_INDEFINITE_TERMINAL=<id>` and/or `PI_INDEFINITE_TERMINAL_APP=/path/to/app`, or set `PI_INDEFINITE_TERMINAL=off` to print manual commands. |
| macOS Automation prompt on first Ghostty/iTerm `remind` | AppleScript (`osascript`) sending window commands | Approve the one-time macOS Automation permission, or switch to `PI_INDEFINITE_TERMINAL=terminal` / `kitty` / `wezterm` / `alacritty` (no AppleScript used). |
| Offline auto-pause not triggering on Linux | `scutil` network watch is macOS-only | Non-macOS hosts intentionally fail open (`online`) so loops never stall unexpectedly. |
| `node --test` fails with syntax error | Node < 22.6 lacks `--experimental-strip-types` | Upgrade to Node >= 22.6 (`brew upgrade node`). OMP itself still loads `indefinite.ts` via Bun. |
