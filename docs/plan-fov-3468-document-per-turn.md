# Plan: one Hindsight document per turn (FOV-3468)

_2026-12-17. Plan only; no code in this PR. Base: `lwd/v1.5.0` at `v1.5.0-lwd.9` (the tag every host pins)._

## Why

Auto-retain sends each turn with `document_id=session-<piSessionId>` and `update_mode=append`
(`index.ts` ~1109 and ~1176). On Hindsight 1.3.2 every append re-cuts the last stored chunk and
re-extracts its facts. Measured 15→16 Dec: 987 of 1,512 extracted facts (65%) were
re-extractions, ~7.8 facts and ~7.6 observations dropped and rebuilt per append
(`/opt/shared/memory/tools/hindsight/append-seam-reextraction.md`). A turn that lands in a
document of its own has no stored chunk to re-cut, so that rework goes to ~0.

## Change

1. **Document id: `turn-<piSessionId>-<userEntryId>`.** `userEntryId` is the pi session entry id
   (8 hex chars) of the user message the turn answers; `getLastUserMessage()` already finds that
   entry, it will return its id too. The id is deterministic, so a second `agent_end` for the
   same turn replaces the document instead of adding a duplicate. Fallback when no entry id is
   available: `turn-<piSessionId>-<Date.now()>`.
   The `session-` prefix is kept off new ids on purpose: old append documents stay recognisable.
2. **Drop `update_mode: "append"`** in both the async and sync paths (Hindsight default = replace).
3. Everything else stays: transcript format, 50 KB cap, `context` (first 100 chars of the
   prompt), `timestamp`, `#tags`, opt-outs, banks.
4. Tests: update `test.ts` (the `session-{sessionId}` case at ~721 and the mock at ~250) to
   assert the new id and the absence of `update_mode`; add one case for the fallback id.
5. README: lines ~56, ~275, ~283 describe append mode; rewrite them to "one document per turn".
6. **Rebuild `index.js`** (`npm run build`) and commit it with the source — pi loads the
   artifact, not `index.ts` (trap 0 in `pi-hindsight-verification-run-gotchas.md`).
7. Tag `v1.5.0-lwd.10`, bump the pin in each host's `~/.pi/agent/settings.json`.

## What happens to the rest

| Area | Effect |
|---|---|
| Recall | None. Recall reads facts and observations, never documents; pi-hindsight never filters by document id. |
| Dedup / consolidation | Observations already merge facts across documents. Without the re-cut, observations stop being deleted and rebuilt every turn, so consolidation load should drop too. |
| status-gc (FOV-2948) | None. It selects facts by issue, not by document; no `document_id` use in `tools/status-gc/`. |
| `hindsight_retain` tool | Unchanged (it never sent a `document_id`). |
| Existing `session-*` documents | Left as they are (7,734 of 8,929 docs today). A resumed session stops growing its old document; new turns go to new ones. No migration (out of scope on the issue). |
| Document count | +1 per retained turn per bank: ~50–270 retains/day lately, so roughly +100–300 rows/day on `documents` (PK `(id, bank_id)`, indexed by bank). Negligible for pg0. |
| Extraction context | The one real trade-off. With append, the re-cut chunk carried the end of the previous turn, so a turn like "yes, do that" had its antecedent in view. Per turn, only the `context` string (prompt prefix) gives that. Expect slightly vaguer facts on short follow-up turns. Checked in the measurement below. |

## Rejected

- **Keep append, send bigger batches** (retain every N turns): fewer re-cuts but still some, and
  loses turns if a session dies between batches.
- **Config flag for append vs per-turn:** no consumer wants append once the rework is gone; one
  code path.
- **`session:<id>` tag to regroup turns:** tags are a Hindsight recall filter and today carry only
  the user's explicit `#tags`; nobody reads a per-session tag. The id prefix already groups them.

## Rollout and measurement

1. Merge, tag `lwd.10`, pin on devbox3 first; one throwaway run from a project dir against a
   scratch bank (traps 0–1): the new document appears under `/documents` with a `turn-` id, and
   `async_operations.result_metadata->'document_events'` shows `facts_removed = 0`.
2. Pin on the other hosts.
3. 24h after the last host: same query as FOV-3268/FOV-3432 (sum `facts_removed` / sum
   `facts_added` for `operation_type='retain'`). **Done when re-extraction < 5%** (was 65%).
   Also report facts per retain against 15–16 Dec as the quality guard, and spot-check 10 facts
   from short follow-up turns. If facts are clearly worse, revert the pin to `lwd.9` (one line
   per host) and reopen.

## Out of scope

- Hindsight server upgrades or config (upgrade done in FOV-3432).
- Rewriting or merging existing `session-*` documents (needs its own plan; revisit if recall
  quality suffers).
- Root-owned `.git` files in the multica-local-workdir checkout (FOV-3440).
