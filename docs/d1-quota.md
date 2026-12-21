# The D1 free-tier read budget, and why the whole account went dark on 21 Dec 2026

Written 21 Dec 2026, after the account's D1 was refused for ~9 hours. Every number here came from
Cloudflare's GraphQL analytics (`d1AnalyticsAdaptiveGroups`, `d1QueriesAdaptiveGroups`), not from
guessing at the code.

## The limit is per account, not per database

Workers Free gives **5,000,000 rows read per day, 100,000 rows written per day, for the whole
account** (source: developers.cloudflare.com/d1/platform/pricing). Production, staging and the caps
preview database all spend from that one pot, and it resets at 00:00 UTC = 02:00 Cairo.

When it runs out, **every query that reads a row is refused on every database in the account** —
the API returns `D1_ERROR: Your account has exceeded D1's free tier daily row read limit`, and the
app answers 503/500 until the reset. `SELECT 1` still works, which is why `/api/health` reported
`db.ok:true` with an error string instead of a clean failure.

## What happened on 21 Dec

| | rows read | share |
|---|---|---|
| production (`2002ee11`) | 464,705 | 9% |
| staging (`afb5649f`) | 4,767,643 | 91% |
| caps preview (`94b36eb5`) | 3,310 | — |
| **account** | **5,235,663** | 100% |

The account crossed 5M at **13:00 UTC (15:00 Cairo)**. From 17:00 Cairo the app was dead. The day
before, the whole day was 755k.

Production alone was never near the ceiling. Staging spent the budget in bursts:

- 08:00–11:00 UTC: 355k, 667k, 855k, 894k rows an hour.
- 13:27 UTC, one minute: **1,300 queries, 604,268 rows**. The single worst statement was the
  verify-fail guard, `SELECT COUNT(*) FROM events WHERE user_id=? AND name='verify_fail' AND
  created_at>=?` — **97 calls, 557,643 rows, 5,749 rows per call**. The `events_name_created` index
  leads with `name`, so it still read every failure in the hour before filtering by user.
- The same minute shows 60–64 calls each of `CREATE TABLE IF NOT EXISTS daily_claims`,
  `CREATE INDEX IF NOT EXISTS withdrawals_status`, `ALTER TABLE tr_orphans …` — the whole
  `ensureSchema` batch, running about once a second, which means roughly 60 cold starts a minute or
  a schema step that never set its flag.

## Rules that keep this from happening again

1. **A test suite does not belong on staging.** `tests/serve-local.mjs` + `tests/harness.mjs` run the
   same worker against a local SQLite; `tests/guards.mjs` runs in-process. Staging is for a final
   smoke, not for a loop of full suites. Each full critical-path run against staging costs more than
   the last one, because the tables it scans grow with every run.
2. **Every `COUNT(*)` that only answers "at least N?" reads N+1 rows, not the table.**
   `SELECT COUNT(*) FROM (SELECT 1 FROM … LIMIT N+1)` is the same decision at a fixed price.
3. **Index the column you filter by, not the one that looks selective.** The per-user event counts
   need `events(user_id, name, created_at)`; `(name, created_at)` still scans the window.
4. **Staging holds test data, and test data must be pruned.** A `verify_fail` row written by a guard
   test is charged to production's budget on every later run.
5. When the budget is gone it is gone: nothing in the app can work around it. The only defence is
   not spending it.

## Checking it

```graphql
{viewer{accounts(filter:{accountTag:"<account>"}){
  d1AnalyticsAdaptiveGroups(limit:60,filter:{date_geq:"2026-12-21"},
    orderBy:[date_ASC]){sum{rowsRead rowsWritten readQueries}
    dimensions{date databaseId}}}}}
```

and, for the worst statements of a day, the same with `d1QueriesAdaptiveGroups` ordered by
`sum_rowsRead_DESC`, which carries the SQL text in `dimensions.query`.

## The schema step was running on every cold start, and on every request that followed a failure

`ensureSchema` was guarded only by an in-memory flag. A new isolate starts with that flag empty, so
it re-ran the whole schema — 30 `CREATE`/`CREATE INDEX` statements, 18 `ALTER`s, then the integrity
indexes. And when the batch threw, the flag was never set, so **every following request paid for the
whole batch again**. Staging showed 60–64 calls of each schema statement inside a single minute.

The fix is a durable marker: the worker writes `meta('schema') = SCHEMA_VERSION` after a successful
build, and a fresh isolate reads that one row instead of rebuilding. A failing step is remembered for
a minute so it cannot be retried thousands of times.

Measured with `tests/harness.mjs`, resetting the in-memory flag between requests to imitate a cold
isolate:

| request | DDL statements | all queries |
|---|---|---|
| first request, empty database | 60 | 68 |
| new isolate, same database | **0** | 7 |
| another new isolate | **0** | 7 |
