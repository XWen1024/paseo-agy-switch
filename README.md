# Paseo Antigravity Switch (`paseo-agy-switch`)

A lightweight Antigravity (`agy` CLI) account switcher, sidebar quota bar, and opt-in quota-exhausted auto-switcher plugin for [Paseo](https://paseo.sh).

## Features

- **Native-style status bar**: Displays the active account's Gemini 5-hour (`5h`) and weekly (`wk`) remaining quota in a single sidebar footer row aligned with Paseo's built-in usage bar.
- **One-click popover**: Click the quota bar directly to view reset countdowns, manually refresh quota, save the current login, add another Google account, enable/disable accounts in the switching pool, or switch between saved accounts.
- **Opt-in quota-exhausted auto-switching** (disabled by default; zero behavior change when off):
  - **Zero idle-account probing**: Records each account's quota snapshot only while it is active, and computes reset-window recovery offline from saved `resetTime` timestamps.
  - **Candidate ranking**: Skips disabled and depleted (`<= 5%`) accounts, matches the configured quota group (`any` / `active` / `gemini` / `claude`), prefers finishing accounts whose 7-day weekly timer is already ticking (`>= 15%` remaining) before starting an untouched 100% account, then ranks by `5h` remaining, weekly remaining, and `lastUsedAt`.
  - **Depletion detection**: Triggers on `0%` remaining quota, or `<= 5%` remaining confirmed by a Paseo `agent.turn.after` quota-exhausted failure.
  - **Active-work & process safety**:
    - Never interrupts running turns, background agents, running `backgroundWork`, or pending permission prompts — automatically defers and displays the exact blockers in the popover.
    - Uses a switch barrier in `agent.open.before` so newly opening `agy` sessions wait while credentials are being swapped.
    - Performs fail-closed process detection (distinguishing Paseo-owned `agy acp` sessions from external terminal `agy` / `language_server` processes) and post-write credential readback verification to prevent cross-account overwrites.
    - When `reloadIdleSessions` is enabled, gracefully stops idle Paseo-owned `agy acp` processes, swaps credentials, and reloads only recently active affected sessions (up to 3).
  - **Interactive countdown & optional guarded auto-resume**:
    - Configurable countdown (`0s` / `6s` / `10s`) with Pause, Resume, Switch Now, Cancel (snoozes the current depleted window), and target switching, plus a persisted 120-second cooldown.
    - Optional `autoResumeFailedTurn` (disabled by default): after a quota-failed turn is switched and reloaded, waits 5–7s, verifies the new account's live quota and that the user has not intervened, then resumes that turn at most once per turn and at most 3 times per hour.
- **Safe credential handling**:
  - Uses only official local `agy usage --json` for quota queries and `agy acp --disable-telemetry --login` for adding accounts.
  - Zero third-party API calls and zero background polling when auto-switch is disabled.
  - Stores snapshots under `~/.paseo/agy-switch/` (`0700` directory, `0600` files).
  - On macOS, reads and writes the `service="gemini"`, `account="antigravity"` login keychain entry via `/usr/bin/security -i` (stdin) with lossless `go-keyring-base64` encoding.
  - On Linux/SSH, reads and writes `~/.gemini/antigravity-cli/antigravity-oauth-token` atomically (`0600`).

> **Note**: Automatic multi-account rotation and turn resumption are opt-in features. Use only with accounts you own and in accordance with Google's Terms of Service.

## Requirements

- Paseo `>= 0.18.2`
- Official `agy` CLI installed and available on the daemon host
- macOS or Linux

## Installation

Install directly from GitHub:

```bash
paseo plugin add git:yantaolu/paseo-agy-switch
```

Or install from a local checkout:

```bash
paseo plugin install /absolute/path/to/paseo-agy-switch
```

## Usage

1. Click the Antigravity quota bar in Paseo's sidebar footer to open the popover.
2. Save your current `agy` login with an alias (only shown when the current login is not yet saved), or click **+ 添加账户** to sign in to another Google account in an isolated temporary flow without affecting your active session.
3. For manual switching, end any running `agy` sessions (or keep idle-session reload enabled), click the target account, and confirm.
4. To enable automatic switching on quota exhaustion, toggle **额度用尽自动切号** on in the popover and choose your quota group, countdown duration, idle-session reload, and optional guarded auto-resume settings.

## Development

```bash
npm install
npm run typecheck
npm test
paseo plugin reload paseo-agy-switch
```

## License

Apache-2.0
