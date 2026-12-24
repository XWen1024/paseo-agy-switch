Antigravity Switch is a lightweight Paseo plugin for managing local Antigravity (`agy` CLI) accounts, viewing the active account's 5-hour and weekly quota in the sidebar status bar, and optionally auto-switching accounts when quota runs out.

The plugin mounts a single compact quota bar in Paseo's sidebar footer styled to match the built-in usage summary. Clicking the bar opens a popover to inspect reset countdowns, refresh quota on demand, save the current login, add another Google account, switch manually between saved account snapshots, or enable opt-in quota-exhausted auto-switching. When auto-switch is enabled, the plugin ranks backup accounts using locally recorded offline snapshots (accounting for elapsed reset windows without probing idle accounts), defers safely whenever any running turn, background work, pending permission prompt, or external `agy` process is active, verifies credentials on readback after switching, reloads recently active idle Paseo sessions, and optionally resumes a single quota-failed turn under strict rate limits (disabled by default).

## Setup

- Requires Paseo 0.18.2 or later and the official Antigravity (`agy`) CLI installed on the daemon host.
- Supported on macOS and Linux (including SSH sessions).
- Sign in to Antigravity in your terminal with `agy`, or click the Antigravity quota bar in Paseo's sidebar footer and choose "Add account" to sign in through the official `agy acp --disable-telemetry --login` OAuth flow.
- Auto-switch and auto-resume are both disabled by default and can be enabled per host from the popover.

## Data access, permissions, and limitations

- Local commands: executes `agy usage --json` for the active login only (never probing idle accounts), `agy acp --disable-telemetry --login` when adding an account, `ps` to detect running `agy` / `language_server` processes (fail-closed if unavailable), and macOS `/usr/bin/security` (via stdin) to read and update the `service="gemini"`, `account="antigravity"` login keychain entry.
- Network requests: the plugin makes no direct network calls of its own. All authentication and quota requests are performed by the local `agy` CLI with Google's official endpoints.
- Local storage: saves account metadata, offline quota snapshots, auto-switch preferences, credential snapshots, and the latest usage cache under `~/.paseo/agy-switch/` with directory permissions `0700` and file permissions `0600`.
- Polling discipline: zero background polling when auto-switch is off. When auto-switch is enabled, monitors active-account quota via Paseo turn lifecycle hooks and a 60-second active-account check with a 120-second switch cooldown.
