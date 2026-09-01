# Changelog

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
