/**
 * The courthive-query public contract: the shapes of the views this service assembles and owns.
 *
 * Types only — see `bracketView.ts`. Exported to consumers through the `./contract` subpath in
 * package.json, which points at this source file: there is nothing to compile because there is no
 * runtime value, and a source entry cannot go stale against a build the way a `build/` path can.
 */

export type {
  BracketMatchUp,
  BracketParticipant,
  BracketRound,
  BracketSeed,
  BracketSide,
  BracketStructure,
  BracketView,
} from './bracketView';
