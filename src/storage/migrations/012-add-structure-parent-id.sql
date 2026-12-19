-- 012-add-structure-parent-id.sql
-- Nested round-robin group sub-structures are now projected. Previously cast() /
-- the CFS producer emitted only the TOP-LEVEL structure of each draw, so for a
-- ROUND_ROBIN draw only the CONTAINER got a query_structures row while every
-- group matchUp's structure_id pointed at an ITEM group with NO row — a broken
-- query_match_ups.structure_id -> query_structures join for 100% of RR matchUps.
--
-- The producer now walks nested structures and emits a row per group, each
-- carrying parent_structure_id = its owning CONTAINER (NULL for a top-level
-- structure) so the container/group hierarchy is reconstructable.
--
-- Idempotent DDL. Column mirrors the factory `readModel.structureRow` builder and
-- tableMeta.ts EXACTLY. Plain nullable text (no FK): the container and its groups
-- are inserted in the same delta batch, and matchUps join on structure_id, so a
-- self-referential FK would only add apply-order fragility for no query benefit.

ALTER TABLE query_structures ADD COLUMN IF NOT EXISTS parent_structure_id text;
CREATE INDEX IF NOT EXISTS query_structures_parent_idx ON query_structures (parent_structure_id);
