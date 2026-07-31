# Simple Jira Worklog

Firefox MV2 extension. Logs time to Jira Cloud, and imports macOS Calendar
meetings through a native messaging host.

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
first in every context** — first entry in `background.scripts`, and a classic
`<script>` before the module in `popup.html`. Without it Chromium dies on
`browser is not defined`.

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

- `native/` — Swift EventKit host. Read-only. `native/install.sh` builds and registers it.
- `popup/services/` — no DOM. `worklog.js` is pure and is where domain rules are tested.
- `popup/popup.js`, `popup/calendar-ui.js` — UI only. Never builds a URL or a native message.

## Feature loop

1. Code + test (pure logic goes in `services/`, so it can be tested)
2. Run `node --test tests/*.test.mjs`
3. Commit code and docs together
