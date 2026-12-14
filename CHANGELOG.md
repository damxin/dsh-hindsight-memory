# Changelog

## 0.3.0 — 2026-12-15

Ported to DeepSeek Harness `0.3.0-rc.2`. On `0.2.0-rc.1` the profile's
compatibility gate **refused this plugin outright** — it declared
`@deepseek-ai/dsh-agent`/`-session`/`-settings` peers at `^0.2.0-rc.1`, so the
runtime rejected the package with `incompatible-version` and never loaded it.
The runtime requirements are now declared once, in `engines.dsh`, which the
loader checks on its own and which ignores the peer ranges.

### Host half

- **The version gate.** The manifest declares
  `engines.dsh: "^0.3.0-rc.2"` — the running version with its prerelease
  suffix, so `^0.3.0` would have rejected `0.3.0-rc.2` itself. The
  `@deepseek-ai/dsh-*` peers moved to the matching range for the same
  information, but `engines.dsh` alone decides.
- **The injected message carries the harness's reminder frame.** The memory
  block is now delivered as `<system-reminder>…</system-reminder>`, the frame
  the harness wraps its own injected context in (`dsh-time-context`,
  `dsh-latest-reminder`, `dsh-agent-loop`'s runtime-context projection).
  Without the frame the model reads the recalled memories as if the person
  had typed them.
- **The frame cannot be closed early.** A stored memory containing
  `</system-reminder>` is escaped exactly as the harness escapes its runtime
  context, so recalled text cannot end the frame and have the rest of it read
  as the person's words.
- **The downstream decision is preserved.** `PreStepDecision` grew
  `startsRequestSeries`; the injected decision is now the downstream decision
  spread with the memory block appended, instead of a decision rebuilt from
  its `kind` alone, which silently dropped every field but `kind` and
  `messages`.
- **Messages are frozen all the way down.** The injected message is detached
  from its inputs and deeply frozen, matching the harness's own
  `createUserMessage`. The plugin reproduces that helper locally because a
  linked package resolves its imports from its own directory, not from the
  runtime's installation.
- Unchanged: the `agent/pre-step` waterfall contract, the append-driven
  `session/event` retain, the trivial-prompt skip, the per-turn recall claim,
  the subagent switch, and the volatile live-editable config.

### Browser half

- The card reads the runtime's current `ConfigFormSnapshot`
  (`status`/`value`/`base`/`user`/`revision`/`writable`); the removed `mode`
  field is gone. The `settings.section` registration shape, the namespace
  binding through `ctx.configForms.get("hindsight-memory")`, and the
  unconditional registration are unchanged and still correct on this runtime.

### Packaging

- `locale/en.json` and `locale/zh.json` carry `meta.title` and
  `meta.description`, so the Plugins page lists the bundle under a real name
  instead of the raw package name.

### Build and tests

- `tests/plugin.test.mjs` covers the reminder frame, the frame escaping, and
  the downstream-decision passthrough (27 checks); `tests/client.test.mjs`
  uses the current snapshot shape.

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
