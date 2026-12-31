# courthive-query

The **read side** of the [CourtHive](https://courthive.com) competition platform: a NestJS + Postgres service that
keeps flattened, indexed SQL projections of tournament data and answers cross-tournament questions with plain SQL
joins.

The write side of CourtHive stores each tournament as a single
[CODES](https://github.com/CourtHive/competition-factory) record, which is a superset of the ITF's
[TODS](https://itftennis.atlassian.net/wiki/spaces/TODS/overview). One nested document per tournament is the right
shape for running a tournament. It is the wrong shape for questions that span many tournaments, such as *every match
this person has played*, *this team's season*, or *which published tournaments open for entries next month*. Answering
those from the documents means loading and walking every record. courthive-query answers them from the projections
and never deserializes a tournament record.

## Where it sits in the ecosystem

```mermaid
flowchart LR
  TMX["TMX<br/>(tournament desk client)"] -- executionQueue --> CFS
  CFS["competition-factory-server<br/>(mutation authority)"] -- "per-row deltas<br/>(projection_queue outbox)" --> PG[("shared Postgres")]
  PG -- drained by --> Q["courthive-query"]
  Q -- "query_* tables" --> PG
  Relay["score relay"] -- "point-by-point writes" --> Q
  Q -- "public + personal reads" --> Public["courthive-public"]
  Q -- "tournament search" --> TMX
  Q -- "point-history resume" --> Epixodic["epixodic (scoring app)"]
```

| Component | Role relative to this service |
|---|---|
| [`competition-factory`](https://github.com/CourtHive/competition-factory) | The shared engine. Its `readModel` toolkit defines the row shapes and turns record changes into row deltas. This repo generates its column allow-list from that toolkit. |
| [`competition-factory-server`](https://github.com/CourtHive/competition-factory-server) (CFS) | The **producer**. Factory notice subscriptions inside each mutation enqueue per-row deltas onto a durable Postgres outbox (`projection_queue`). It never re-projects whole records. |
| **courthive-query** (this repo) | The **consumer** and **query API**. It owns the `query_*` tables, applies deltas idempotently in sequence order, and serves the reads. |
| [`TMX`](https://github.com/CourtHive/TMX) | Tournament desk client. Uses tournament search for calendar discovery. Operator-tier program reads require an admin role. |
| [`courthive-public`](https://github.com/CourtHive/courthive-public) | Public viewer. Uses program directories, team seasons, and the signed-in "My CourtHive" pages. |
| Score relay and [`epixodic`](https://github.com/CourtHive/epixodic) | The relay writes point-by-point history here. Scoring clients read it back to resume a match. |

The split follows CQRS. CFS remains the strong-consistency authority for anything a tournament director edits and needs
to see immediately (read-your-writes). Provider-scoped, public, personal, and reporting reads live here, where they
cannot slow down the mutation path.

## Capabilities

### Projection consumer

- Drains the `projection_queue` outbox in `seq` order and applies each delta as an idempotent `UPSERT` or `DELETE`.
  Progress is tracked by a watermarked cursor in `query_projection_cursor`.
- **Seq-gap guard.** `seq` is assigned at insert, not at commit, so a gap can mean a transaction that is still in
  flight. The consumer holds at the first unsettled gap and steps over it only after Postgres transaction snapshots
  prove it can never be filled.
- **Told when to drain, and says when it has.** CFS sends the Postgres notification `projection_queue_written` after
  each commit that wrote outbox rows. The consumer listens on a connection of its own and drains at once, so a change
  is applied within milliseconds instead of at the next poll. After applying a batch it sends `projection_applied`
  with a JSON array of the tournament ids it applied, which CFS uses to tell clients that a reread will find the
  change. Both are hints. The poll stays as the fallback: a lost notification, a lost connection (reopened with a
  growing delay) or a CFS that sends none costs at most one poll interval. A gap is still held for at least one poll
  interval, however the drain that found it was started. `LISTEN` needs a session of its own, so a
  transaction-pooling proxy between this service and Postgres does not carry it.
- **Snapshot spans.** A full re-projection of one tournament arrives as a span between begin and end markers. The
  consumer checks the span's delta count, purges that tournament's rows, and applies the span together.
- **Singleton.** A session-scoped Postgres advisory lock guarantees that only one consumer drains a given database.
- **Schema guard at boot.** The service refuses to start if the primary keys it would use as `ON CONFLICT` targets do not
  match the live schema. A stale build therefore cannot silently drop inserts.
- **Allow-listed writes.** Only tables and columns in the registry (`tableMeta.ts`) can be written. All values are
  parameterized. The column lists are generated from the factory (`pnpm gen:read-model-columns`), and
  `pnpm check:read-model-columns` fails the build when they drift.
- **Outbox pruning.** A scheduled job deletes outbox rows that every consumer has applied and that are older than a
  retention window. It deletes in bounded batches and never touches unapplied rows.

### Read-model tables

The service owns and migrates these tables in the shared database. They are prefixed `query_` so they never collide
with CFS's own tables.

| Area | Tables |
|---|---|
| Tournaments and discovery | `query_tournaments`, `query_tournament_discovery`, `query_participant_publish` |
| Events and draws | `query_events`, `query_draws`, `query_structures`, `query_seeds`, `query_entries` |
| Matches | `query_match_ups`, `query_match_up_competitors` |
| Venues and scheduling | `query_venues`, `query_tournament_venues`, `query_courts`, `query_order_of_play`, `query_scheduling_profile` |
| Point-by-point | `match_up_point_history` |
| Bookkeeping | `query_projection_cursor`, `query_schema_migrations` |

Migrations live in `src/storage/migrations/` and are applied in order at boot, each in its own transaction. If any
migration fails, the service does not start. The migration runner uses its own tracking table and advisory lock, so it
never races CFS's migrations on the shared database.

#### Logged or unlogged

The `query_*` read-model tables hold derived data that CFS can rebuild from the stored tournament records, so by
default they follow CFS's outbox (`READ_MODEL_TABLES=follow`). They are UNLOGGED exactly when `projection_queue` is,
which is CFS's own default. An unlogged table writes no WAL, but:

- **A crash empties it.** CFS's Projection-Producer recovers: it requests a rebuild of every tournament and writes a new
  epoch to `projection_outbox_sentinel`. This consumer checks the epoch on every poll. It holds while the sentinel is
  missing, then resets its cursor to 0 under the new epoch and applies the rebuild. Until the rebuild completes, the
  read model lags the tournament records.
- **Streaming replicas and physical base backups do not carry its contents.**

Set `READ_MODEL_TABLES=logged` to keep the tables crash-safe and replicated, for example when queries are served from a
replica. There is no plain `unlogged`: read-model tables that are unlogged while the outbox is logged would be emptied
by a crash with nothing to request the rebuild.

The setting is applied at startup, under the consumer's singleton lock, to the tables whose persistence differs. A
switch rewrites each table under an exclusive lock, and switching to logged writes the tables to the WAL, so change it
in a maintenance window. `query_projection_cursor` always stays logged. `/health/projection` reports `readModelTables`,
`outboxEpoch`, `outboxRecovering` and `outboxResets`.

### Query API

| Method and path | Auth | Returns |
|---|---|---|
| `GET /tournaments/search` | Public | Faceted search over published tournaments. Filters: `q`, `providerId`, `startAfter`, `startBefore`, `entriesCloseAfter`, `tournamentLevel`, `levelSystem`, `levelValue`, `genders`, `ageCodes`, `categoryTypes`, `excludeCancelled`. Paging: `limit` (max 100) and `offset`. |
| `GET /programs` | Public | Directory of teams that have publicly visible duals, with a dual count for each. |
| `GET /programs/:teamId/duals` | Public | A team's publicly visible season. Includes away duals owned by the host's provider, without duplicating the record. |
| `GET /programs/:teamId/participations` | Admin | A team's full season, published or not, for operator consoles. |
| `GET /me/participations` | Signed in | Tournaments the caller has entered. |
| `GET /me/matches` | Signed in | The caller's matches. These are shown whatever their publish or embargo state. |

### Operator catalogue (CMX candidate)

`GET /operator/tournaments` returns tournament IDs, names and a resolved `timeZone` when available. `GET /operator/day?tournamentId=…&date=YYYY-MM-DD`
returns scheduled match IDs, round, status and display names for that projected schedule date. Both accept an optional
exclusive `after` ID and return up to 101 rows in ID order for a 100-row page with one lookahead. Both send
`Cache-Control: no-store`.

Add `&view=desk` to the day request for a single tournament-day snapshot. Omit the cursor.
When present, `timeZone` is the tournament clock resolved by Factory. It applies to the requested calendar date.
The authenticated snapshot may include a working schedule before publication. Public clients continue to use
the published schedule endpoint.
The response has `courts` (including empty courts, with venue and court labels) and `matches`
(event, round, two sides, projected result and placement). The same SQL statement checks ownership,
membership and grants and reads both lists. The desk rejects more than 1,000 matches or 500 courts
with HTTP 413. A denied request still uses the denial header and empty array described below.

- `placement: null` means the placement was withheld, is not projected yet or cannot be matched to the
  authorized court catalogue. No venue, court, time or order is disclosed for that match.
- A placement object with `courtId: null` is a dated match without a court assignment. Treat times
  as schedule values. The response makes no claim about readiness or court availability.
- A visible assigned match may include `placement.calledAt` for a call on the selected tournament day.
  Calls are historical. Use the current match status to distinguish a called match from play or completion.
- Migration `028-matchup-placement-and-operator-time-zone.sql` and the Factory 8.6.0 column list supply the schedule fields.
  Migration `029-operator-day-index.sql` adds only the ordered tournament-day index.
  Rebuild old projections from the source tournaments. Rows keep `schedule_projected=false` and withhold placement
  until the projection runs. Never mark historical matches as projected by filling the marker alone.

The verified HiveID admin-audience session must select a current member provider. SQL finds candidates with a live,
tournament-wide scoring grant at the tournament’s current provider. Before returning official rows, Query asks CFS
for the caller’s access to those tournament IDs. CFS uses the same official scoring gate as the match route. A director
with only a grant gets an empty catalogue and day list. A committed score can precede its day projection.

Configure `CFS_OPERATOR_BASE_URL` on Query with the trusted CFS base URL (including any proxy prefix), using HTTPS
across hosts. Query forwards the caller’s bearer token only to that service, refuses redirects and checks access on
every request. A denied day request returns an empty list with `X-CMX-Official-Access: denied` so CMX can refresh
its catalogue when access changes. A CFS outage returns a service error. A CFS throttle preserves HTTP 429 and `Retry-After`.

CFS answers 404 on that route while official operator access is switched off there. That is a setting, not an outage:
nobody holds official access, so Query answers as it does for an account without it, with an empty catalogue and a
denied day list, and logs once when this starts and once when it ends. A wrong `CFS_OPERATOR_BASE_URL` also answers
404, which is why it is logged. Any other failure of that call (a timeout, a 5xx, a redirect) is still a service error.

**Public visibility** is decided by SQL predicates evaluated with `now()` at query time, and is never stored as a flag.
A match is public when it is published and its embargo has lifted. A tournament is public when it is published and its
`visible_from` instant, if any, has passed. Embargoes therefore lift on time without re-projection. Every public read
uses the same predicate, defined once in `publicVisibility.ts`.

### Point-by-point history

The service also stores durable point-by-point history for each matchUp. The score relay writes it. Scoring clients
read it to resume or hydrate a match.

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /match-up-point-history/:matchUpId/points` | `score` role | Append one point. Creates the history on the first point. |
| `PUT /match-up-point-history/:matchUpId/points` | `score` role | Replace the point list, for corrections or a promoted crowd-scoring session. |
| `PUT /match-up-point-history/:matchUpId/state` | `score` role | Save the sport-agnostic runtime state. Returns 409 when the optimistic version does not match. |
| `GET /match-up-point-history?tournamentId=` | Signed in | List a tournament's histories. |
| `GET /match-up-point-history/:matchUpId` | Signed in | Fetch one matchUp's full history. |

### Health and observability

| Path | Reports |
|---|---|
| `GET /health` | Liveness, plus whether the Node version meets the runtime floor. |
| `GET /health/core-db` | Connectivity to the shared database. Returns 503 when it cannot be reached. |
| `GET /health/projection` | Consumer cursor, queue head, lag, applied and failure counts, and the last error. `wakeListening` is false while outbox-written notifications are not heard and the poll alone drains. |
| `GET /health/projection/prune` | Prune watermark, rows deleted in the last run and in total, and the last run time and error. |

### Authentication

This service **verifies** tokens and never issues them. It accepts the same bearer JWTs as the rest of the ecosystem:

- ES256 and ES384 tokens, verified against public keys selected by `kid`. The method follows the key (P-256 is
  ES256, P-384 is ES384); a token that names another method than its key calls for is refused. Both a current and a
  previous key are supported, for rotation.
- Legacy HS256 tokens signed with a shared secret. This path can be disabled with `JWT_ACCEPT_HS256=false`.
- `alg: none` and any other algorithm are rejected.

Role gates (`score`, `admin`/`superadmin`) read the token's `roles[]` claim. All guards fail closed.

## Getting started

### Prerequisites

- Node.js 24 or later
- pnpm (the version is pinned in `packageManager`). Do not use npm.
- PostgreSQL 18. This is the version CI runs.
- A CourtHive database where `competition-factory-server` writes its `projection_queue` outbox. Without one, the
  service starts and serves empty reads, and the consumer waits quietly for the outbox to appear.

### Install and run

```bash
pnpm install
cp .env.example .env    # then fill in PG_* and the JWT settings
pnpm watch              # dev server with reload, on :3150
```

`pnpm-workspace.yaml` links `competition-factory` to a sibling `../factory` checkout. This lets local development
pick up factory changes without a publish. If you do not have that checkout, remove the `overrides` entry before running
`pnpm install`, and the pinned published version is used instead. CI does the same.

### Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3150` | HTTP port |
| `NODE_ENV` | `development` | `development`, `production`, or `test` |
| `PG_HOST`, `PG_PORT`, `PG_USER`, `PG_PASSWORD`, `PG_DATABASE` | `localhost`, `5432`, `courthive`, empty, `courthive` | The shared CourtHive database |
| `JWT_KID`, `JWT_PUBLIC_KEY` | none | Current verification key (PEM SPKI): EC P-256 or P-384 |
| `JWT_KID_PREVIOUS`, `JWT_PUBLIC_KEY_PREVIOUS` | none | Previous key, kept during rotation |
| `JWT_SECRET` | none | Legacy HS256 shared secret |
| `JWT_ACCEPT_HS256` | `true` | Set to `false` to reject HS256 tokens |
| `READ_MODEL_TABLES` | `follow` | `follow` (unlogged exactly when CFS's outbox is) or `logged`. See [Logged or unlogged](#logged-or-unlogged) |
| `PROJECTION_POLL_MS` | `1000` | Consumer poll interval: the fallback when no outbox-written notification is heard, and the shortest time a seq gap is held |
| `PROJECTION_BATCH_SIZE` | `500` | Deltas read per batch |
| `PROJECTION_PRUNE_ENABLED` | `true` | Turns outbox pruning on or off |
| `PROJECTION_PRUNE_MS` | `21600000` (6 h) | Prune interval |
| `PROJECTION_PRUNE_RETENTION_DAYS` | `7` | Minimum age of an applied row before it is pruned |
| `PROJECTION_PRUNE_BATCH_SIZE` | `5000` | Rows deleted per batch |
| `PROJECTION_PRUNE_MAX_BATCHES` | `200` | Maximum batches per prune run |

## Development

```bash
pnpm build                       # compile to build/
pnpm start:prod                  # run the compiled build
pnpm check-types                 # tsc --noEmit
pnpm lint                        # ESLint, fails on any warning
pnpm test                        # unit tests (Vitest)
pnpm test:cov                    # unit tests with coverage
pnpm test:integration            # specs against a real Postgres (see below)
pnpm gen:read-model-columns      # regenerate column allow-lists from the factory
pnpm check:read-model-columns    # fail if the generated allow-lists are stale
```

Integration specs each create a scratch database and run the full migration chain against it, using the same runner as
production. Point them at a cluster you don't mind writing to:

```bash
TEST_DATABASE_URL=postgres://<user>@<host>:<port>/postgres pnpm test:integration
```

### Project layout

```text
src/
  auth/                 token verification and role guards
  config/               typed environment loading
  modules/
    health/             liveness and database checks
    projection/         outbox consumer, delta applier, seq-gap guard, schema guard, pruning
    query/              search, programs, and /me read endpoints
    point-history/      point-by-point storage and API
  storage/              pg pool, migration runner, SQL migrations
scripts/                read-model column generator
```

### Contributing

Commits follow [Conventional Commits](https://www.conventionalcommits.org), enforced by commitlint, and releases are cut
by release-please. Work happens on `dev`. Husky hooks run lint, type checks, and tests before pushing to the default
branch.

## License

[MIT](LICENSE)
