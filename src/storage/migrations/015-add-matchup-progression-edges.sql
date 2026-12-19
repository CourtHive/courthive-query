-- 015-add-matchup-progression-edges.sql
-- Bracket topology on query_match_ups: where the winner and the loser of a matchUp
-- play next, plus the matchUp's position within its round.
--
-- Until now the read model could not answer "where does this winner go", and could
-- not derive it either. `round_position` is not projected, so even the standard
-- single-elimination derivation (round r position p -> round r+1 position ceil(p/2))
-- was unavailable — and that derivation is wrong wherever it matters anyway, since
-- consolation feeds, playoff attachment and qualifying->main do not follow it. The
-- stored edges are the only faithful representation of a non-standard topology.
--
-- Both are first-class STORED fields on the drawDefinition matchUp (verified
-- identical stored vs inContext), so the producer copies rather than derives them.
-- Sparse by nature and NULL is meaningful, not missing:
--   winner_match_up_id — NULL on a terminal matchUp (nothing after the final)
--   loser_match_up_id  — NULL wherever no loser feed exists, which is EVERY matchUp
--                        of a plain single-elimination draw
--
-- Idempotent DDL. Columns mirror the factory `readModel.matchUpRow` builder and
-- tableMeta.ts EXACTLY. Plain nullable text, no FK — deliberately following
-- 012-add-structure-parent-id: the referenced matchUp is inserted in the same delta
-- batch, so a self-referential FK would add apply-order fragility for no query gain.
-- A removed structure's matchUps are deleted while surviving matchUps that pointed
-- at them are updated in that same batch, which an FK would order-constrain.

ALTER TABLE query_match_ups ADD COLUMN IF NOT EXISTS winner_match_up_id text;
ALTER TABLE query_match_ups ADD COLUMN IF NOT EXISTS loser_match_up_id text;

-- Position WITHIN the round — the second half of a matchUp's bracket coordinate.
-- `round_number` alone cannot place or deterministically order a matchUp in a bracket.
-- Nullable because it is genuinely absent for adHoc and round-robin matchUps.
ALTER TABLE query_match_ups ADD COLUMN IF NOT EXISTS round_position integer;

-- Indexed for reverse traversal ("which matchUp feeds this one"), the direction a
-- bracket or next-match query actually walks. Forward traversal is a PK lookup.
CREATE INDEX IF NOT EXISTS query_match_ups_winner_target_idx ON query_match_ups (winner_match_up_id);
CREATE INDEX IF NOT EXISTS query_match_ups_loser_target_idx ON query_match_ups (loser_match_up_id);
