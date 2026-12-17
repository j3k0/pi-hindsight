# Plan: one Hindsight document per turn (FOV-3468)

_2026-12-17, revised the same day after Reviewer's conditions (items 1–4). Plan only; no code in this PR. Base: `lwd/v1.5.0` at `v1.5.0-lwd.9` (the tag every host pins)._

## Why

Auto-retain sends each turn with `document_id=session-<piSessionId>` and `update_mode=append`
(`index.ts` ~1109 and ~1176). On Hindsight 1.3.2 every append re-cuts the last stored chunk and
re-extracts its facts. Measured 15→16 Dec: 987 of 1,512 extracted facts (65%) were
re-extractions, ~7.8 facts and ~7.6 observations dropped and rebuilt per append
(`/opt/shared/memory/tools/hindsight/append-seam-reextraction.md`). A turn that lands in a
document of its own has no stored chunk to re-cut, so that rework goes to ~0.

## Change

1. **Document id: `turn-<piSessionId>-<leafEntryId>`**, where `leafEntryId` =
   `ctx.sessionManager.getLeafId()` at `agent_end`, i.e. the entry id of the last message the
   run persisted (pi persists messages at `turn_end`, before `agent_end`).
   *Why the leaf and not the user entry (review item 1):* `agent_end` fires once per low-level
   run, and `event.messages` holds only that run's messages (pi docs, "agent_start / agent_end").
   A retry, a compaction retry, a queued message or an `agent_before_settle` continuation starts a
   new run with no new user entry, so the next `agent_end` carries a **disjoint** slice under the
   same user entry. Keyed on the user entry, replace would overwrite the first slice. Keyed on the
   leaf, each run gets its own document, nothing is overwritten, and the transcript code stays
   as is. The same run can't end on two different leaves, so the id is still stable for it.
   Uniqueness: pi's `generateId()` draws 8 hex chars and retries on collision against the
   session's ids (full UUID after 100 tries), so leaf ids are unique per session; the
   `piSessionId` prefix separates forks.
   Fallback when `getLeafId()` returns nothing: `turn-<piSessionId>-t<Date.now()>` — not
   deterministic, so a repeat would duplicate. Expected never on pi 1.10; it logs
   `agent_end: no leaf id, fallback document id` and the measurement counts `-t` ids.
   The `session-` prefix is kept off new ids on purpose: old append documents stay recognisable.
2. **Drop `update_mode: "append"`** in both the async and sync paths (Hindsight default = replace).
3. Everything else stays: transcript format, 50 KB cap, `context` (first 100 chars of the
   prompt), `timestamp`, `#tags`, opt-outs, banks.
4. Tests: update `test.ts` (the `session-{sessionId}` case at ~721 and the mock at ~250) to
   assert the new id and the absence of `update_mode`. Add: (a) two `agent_end` events under one
   user entry with different leaves → two different document ids, each with its own run's
   messages (the retry/continuation case from review item 1); (b) the fallback id when
   `getLeafId()` is missing, and its log line.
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
| Existing `session-*` documents | Left as they are (7,734 of 8,929 docs today). A resumed session stops growing its old document; new turns go to new ones. The new path never deletes or replaces an old document, so they stay until someone removes them by hand. No migration (out of scope on the issue). |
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
3. 24h after the last host, same query as FOV-3268/FOV-3432 (sum `facts_removed` / sum
   `facts_added` over `document_events` for `operation_type='retain'`). **Done when
   re-extraction < 5%** (was 65%). Reported alongside, so a miss can be told from a regression:
   - events by `kind` (each event carries `kind`, e.g. `append`) and the `facts_removed` on
     `turn-%` documents that were replaced — a legitimate repeat, not seam rework;
   - remaining `append` events on `session-%` documents (a host still on `lwd.9`);
   - count of fallback `-t` ids.
   **Baseline, 15 Dec 10:00Z → 16 Dec 10:00Z** (same window as the 65%): 127 retain events,
   1,512 facts added (11.9 per retain), 987 removed, **4.1 net new facts per retain**, 77 of
   127 retains removed something. "Facts per retain" after the change is compared with the
   4.1 net figure: with no re-cut, added ≈ net, so ~4 per retain is like-for-like; below 3
   counts as lost content and goes through the quality guard's fail path.
4. **Quality guard, pass/fail:** sample 10 facts from turns whose prompt is under 80 chars
   (follow-ups). Pass = at least 8 of 10 are understandable on their own (name the subject, not
   "it"/"that"). On fail: first ship `lwd.11` with the previous user prompt's first 100 chars
   added to `context` and re-check over 24h; if that fails too, revert the pin to `lwd.9`
   (one line per host) and reopen.

## Out of scope

- Hindsight server upgrades or config (upgrade done in FOV-3432).
- Rewriting or merging existing `session-*` documents (needs its own plan; revisit if recall
  quality suffers).
- Root-owned `.git` files in the multica-local-workdir checkout (FOV-3440).
