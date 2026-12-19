-- 016-add-matchup-score-source.sql
-- Where a TIE's score comes from, so the read model can tell "no line detail exists"
-- from "the lines have not been entered yet".
--
-- Most federations publish only the team result — 3-2, or a games aggregate — and never
-- the per-line detail. Until now such a tie projected identically to one whose scorecard
-- is simply not filled in yet: TIE row present, no RUBBER rows, no way to distinguish
-- them. A viewer rendering "awaiting results" for a season that concluded months ago is
-- the visible symptom.
--
-- Sourced from the factory tieFormat's `scoreSource`, resolved hierarchically
-- (matchUp > structure > drawDefinition > event) by the factory row builder, so the
-- federation declares it once on the event and every tie beneath it projects the value.
--
-- Sparse and NULL is meaningful, not missing:
--   NULL       — DERIVED, the default: the tie score comes from its rubbers
--   'REPORTED' — the aggregate is authoritative; the lines are unpopulated BY DESIGN,
--                so a TIE row with zero RUBBER rows is COMPLETE, not awaiting entry
--
-- Only ever set on match_up_level = 'TIE' rows. Idempotent DDL; the column mirrors the
-- factory `readModel.matchUpRow` builder and tableMeta.ts EXACTLY (a column absent from
-- tableMeta's allow-list is silently dropped from every delta, so the two must agree —
-- see the tableMeta/migration parity guard in tableMeta.spec.ts).

ALTER TABLE query_match_ups ADD COLUMN IF NOT EXISTS score_source text;

-- Partial index: the column is NULL on every STANDARD/RUBBER row and on every derived
-- tie, so the useful query is "find the reported ties", not "group by score_source".
CREATE INDEX IF NOT EXISTS query_match_ups_score_source_idx
  ON query_match_ups (score_source)
  WHERE score_source IS NOT NULL;
