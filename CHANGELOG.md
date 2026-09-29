# Changelog

## 0.2.0 — 2026-09-29

Ported to DeepSeek Harness `0.2.0-rc.1`. The host and browser halves were both
rewritten against the runtime's current contracts; the memory behaviour
(once-per-turn recall, turn-end retain, trivial-prompt skip, subagent control)
is unchanged.

### Host half

- **Config is the entry config now.** The old imperative
  `ctx.settings.register(namespace, schema, { base })` service call is gone from
  the runtime. Live-editable fields are declared `volatile()` on the schema and
  read through a small unwrapper that accepts both a plain value and a reactive
  config reference, so a Settings edit applies on the next turn with no restart
  and no re-registration. `apiKey` carries `role("secret")`, so it is redacted
  from every `settings.describe` answer.
- **Retain is append-driven.** `session/event` now delivers `(session, event)`
  once per committed append and `session.events`/`session.log` no longer exist.
  The open turn's transcript is accumulated as it grows and retained at
  `turn/end`; because seeded history never publishes, a resumed session cannot
  re-retain old turns.
- **Injected messages declare their own source kind.** The harness dropped the
  catch-all `plugin` source kind — each producer names its own. Injections now
  use `kind: "hindsight-memory"` (with `form: "snapshot"` sections), and "the
  human" is exactly `source.kind === "user"`, so harness context injections
  (`time-context`, skill catalogs, reminders) are never queried or retained.
- **`turn/end` reasons**: `aborted` is skipped; the removed `disposed` reason is
  no longer special-cased.
- Declares `@deepseek-ai/dsh-agent`, `-session`, and `-settings` peers at
  `^0.2.0-rc.1`, so the profile compatibility gate now refuses this plugin on a
  runtime it was not built for instead of failing silently at runtime.

### Browser half

- `ctx.settingsScope` was removed from the client runtime; the card binds its
  namespace through the shared `configForms` service
  (`ctx.configForms.get("hindsight-memory")`) instead.
- The page stays a **top-level `settings.section`** entry (id `hindsight-memory`,
  order 20) — the same shape the shipped sections and sibling third-party
  plugins use on this runtime. It declines the host's automatic config page for
  its namespace.
- The registration is **unconditional**. An earlier attempt registered into the
  Plugins page's `plugins.row.config` slot behind
  `configForms.whileServed([...])`, which meant a namespace the Host did not
  report produced *no UI at all* with no error to look at. A page that renders
  "namespace unavailable" is diagnostic; a registration that never happens is
  not.
- A Host-refused write (`ConfigForm.set`/`unset` answering `false`) is now
  surfaced as a save failure with the draft kept.

### Build and tests

- `@deepseek-ai/schemastery` raised to `^3.18.4`: `.volatile()` does not exist in
  3.18.2, and the plugin failed to load against its own bundled copy.
- `tests/plugin.test.mjs` rewritten for the new host contracts (25 checks) and a
  new `tests/client.test.mjs` loads the browser bundle through
  `window.__ModuleLoader__` with `react` stubbed, asserting the registered slot
  key, the injected face, and both rendered views.

## 0.1.1 — 2026-09-01

- fix: strip harness `<system-reminder>` blocks from recall queries — turn-1
  messages embed the skill catalog as a reminder block, which once became the
  entire query and missed every relevant memory.
- fix: raise default `recallTimeoutMs` from 3000 to 8000 and retry transient
  failures once — the first recall after a Hindsight restart can exceed 3s
  while the server warms its lazily imported rerank modules.
- test: regression tests for reminder-stripped queries and reminder-only skips.

## 0.1.0

- Initial release: per-turn auto-recall injection (`agent/pre-step`, once at
  the first LLM call) and turn-end auto-retain (`session/event`), web settings
  card, trivial-prompt skip, session-history query fallback, subagent
  inclusion control.
