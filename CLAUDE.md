# Simple Jira Worklog

Manifest V3 extension, built for Firefox and Chromium. Logs time to Jira
Cloud, and imports macOS Calendar meetings through a native messaging host.

Tests: `node --test tests/*.test.mjs` (pure logic only — no browser, Mac, or Jira needed)

## Never fail silently

**A failure the user cannot see is a failure nobody can fix.** This is the
first rule here, not a nicety: a coworker hit "Connecting…" forever with no
message, and there was nothing to debug from — no console line, no visible
error, no clue whether it was the network, the token, or a dead background page.

Every code path must end in one of: a result, or a message the user can read.

- Every `await` that can hang needs a timeout. A promise that never settles is
  the worst case — the UI just stops, and no error is ever thrown.
- Reset button/loading state in `finally`, never on the happy path only.
- `console.error` everything, even when also shown on screen. The visible text
  is truncated; the console keeps the stack.
- Report the *actionable* cause: "reload the extension", "check the domain",
  not "Error: undefined".
- Never let a rendering failure be handled as an auth failure — don't discard
  working credentials because the UI threw.
- Uncaught errors and rejected promises are surfaced by the `#fatal-error`
  banner wired in `popup/popup.js`. Do not remove it.

## Cross-browser

Code targets the Firefox `browser.*` promise API. `compat.js` shims it onto
Chromium's callback-style `chrome.*` (Chrome, Edge, Brave) and **must load
first in every context**, but MV3 background loading differs by browser, so
`manifest.json` declares both keys under `background`:

- `service_worker: "background.js"` — what Chrome actually uses. A service
  worker is a single file with no way to list compat.js separately, so
  `background.js` opens with an `importScripts("compat.js")` guard that only
  fires when `browser` isn't already defined and `importScripts` exists
  (i.e. only on this path).
- `scripts: ["compat.js", "background.js"]` — what Firefox uses instead (a
  non-persistent event page, not a true service worker). compat.js runs
  first as its own script here, same as MV2, so the guard above is a no-op.

In `popup.html` it's simpler: a classic `<script>` for compat.js before the
module. Skip any of this and Chromium dies on `browser is not defined`.

The service worker is not persistent — it can be unloaded between messages
at any time. `background.js` holds no in-memory state across calls; every
cache and setting lives in `storage.local`, read fresh per message.

Calendar import on Chromium additionally needs the extension id in the native
host manifest: `native/install.sh --chromium-id <id>` (read it from
`edge://extensions`). Firefox needs nothing extra — its id is fixed in the
manifest.

## Live values are damped, never snapped

Anything that updates in real time uses `popup/services/damp.js`:

- **Ease, don't cut.** A number that jumps reads as a glitch.
- **Never follow a placeholder.** While a load is in flight, `hold()` keeps the
  last real value. Following the "loading" zero is what made browsing dates
  bounce value -> 0 -> value on every step.
- **`set()` for resets** (logout, day change) — those are discontinuities, and
  animating them is a lie.
- **One writer per element.** An eased renderer plus a direct `textContent`
  write on the same node flickers.

Motion follows the same idea: the aurora takes impulses and decays (see
`AURORA` in popup.js), so input is never swallowed and never snaps.

## Layers (keep the seam)

- `native/` — two independent, read-only Swift hosts, built and registered
  together by `native/install.sh`: `cal_host` (EventKit, TCC-gated) and
  `git_host` (shells out to `git log`/`show` in a user-bound repo path, no OS
  permission needed). Kept as separate binaries because they sit on different
  trust boundaries — see `git_host.swift`'s header.
- `popup/services/` — no DOM. `worklog.js` is pure and is where domain rules are tested.
- `popup/popup.js`, `popup/calendar-ui.js` — UI only. Never builds a URL or a native message.

## Feature loop

1. Code + test (pure logic goes in `services/`, so it can be tested)
2. Run `node --test tests/*.test.mjs`
3. Commit code and docs together
