import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { Pool, PoolClient, QueryResultRow } from "pg";

interface Config {
  tournamentMatches: number;
  activeMatches: number;
  eventsPerActiveMatch: number;
  longGameEvents: number;
  overtimeSpan: number;
  pinnedReads: number;
  inLockDelayMs: number;
}

interface Sample {
  accepted: number;
  inserted: number;
  updated: number;
  rows: number;
  logicalBytes: number;
  relationBytes: number;
}

interface Timings {
  latency: number[];
  globalWait: number[];
  matchWait: number[];
  projectionWait: number[];
}

interface CommandResult {
  latency: number;
  globalWait: number;
  matchWait: number;
  projectionWait: number;
  inserted: number;
  updated: number;
}

interface HeadRow extends QueryResultRow {
  match_version: string | number;
  event_count: string | number;
  score: string | number;
}

interface VersionRow extends QueryResultRow {
  version: string | number;
}

interface PinnedRow extends QueryResultRow {
  match_id: string | number;
  event_count: string | number;
  payload: unknown;
}

interface BooleanRow extends QueryResultRow {
  acquired: boolean;
}

const databaseUrl = process.env.TEST_DATABASE_URL;
const enabled = process.env.LIVE_SCORING_BENCHMARK === "1";
const postgresDescribe = databaseUrl !== undefined && enabled
  ? describe
  : describe.skip;

describe("live-scoring benchmark guard", () => {
  it("rejects non-loopback and broad database targets", () => {
    expect(() => guardDatabase(
      "postgresql://user@example.com/ruski_live_test"
    )).toThrow(/loopback/i);
    expect(() => guardDatabase(
      "postgresql://user@127.0.0.1/postgres"
    )).toThrow(/disposable/i);
    expect(() => guardDatabase(
      "mysql://user@127.0.0.1/ruski_live_test"
    )).toThrow(/protocol/i);
    expect(() => guardDatabase(
      "postgresql://user@127.0.0.1/ruski_live_test?host=example.com"
    )).toThrow(/query/i);
    expect(() => guardDatabase(
      "postgresql://user@127.0.0.1/ruski-live"
    )).toThrow(/disposable/i);
    expect(() => guardDatabase(
      "postgresql://user@127.0.0.1/ruski_live_test"
    )).not.toThrow();
  });
});

postgresDescribe("live-scoring PostgreSQL design benchmark", () => {
  jest.setTimeout(180_000);

  it("measures cumulative copies against append-only checkpoints", async () => {
    if (databaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
    guardDatabase(databaseUrl);
    const config = readConfig();
    expect(config.tournamentMatches).toBe(63);
    expect(config.activeMatches).toBe(8);
    expect(config.longGameEvents).toBe(
      config.activeMatches * config.eventsPerActiveMatch
    );

    const schema = schemaName();
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 12,
      application_name: "ruski-live-scoring-benchmark"
    });
    try {
      const server = await pool.query<{ version: string }>(
        "SELECT current_setting('server_version') AS version"
      );
      await setup(pool, schema, config);
      const lifecycleGate = await verifySharedGateBlocksExclusive(pool, schema);
      expect(lifecycleGate.sharedBlocksExclusive).toBe(true);
      expect(lifecycleGate.exclusiveAcquiresAfterRelease).toBe(true);
      const cumulative = await runDesign(pool, schema, config, "cumulative");
      const appendOnly = await runDesign(pool, schema, config, "append");
      expect(cumulative.historicalCoherent).toBe(true);
      expect(cumulative.finalCoherent).toBe(true);
      expect(appendOnly.historicalCoherent).toBe(true);
      expect(appendOnly.finalCoherent).toBe(true);
      expect(appendOnly.indexNames).toContain("append_changes_pinned_idx");
      expect(appendOnly.final.inserted / appendOnly.concurrent.inserted)
        .toBeLessThanOrEqual(2.2);
      expect(cumulative.final.inserted).toBeGreaterThan(appendOnly.final.inserted);
      expect(cumulative.final.logicalBytes).toBeGreaterThan(
        appendOnly.final.logicalBytes
      );

      const report = {
        schemaVersion: 1,
        benchmark: "live-scoring-materialization-v1",
        evidenceBoundary: "isolated_preflight_not_pi_evidence",
        source: "deterministic_synthetic_events",
        lockProtocol: {
          cumulative: "exclusive_tournament_gate_then_match_then_projection_head",
          appendOnly: "shared_tournament_gate_then_match_then_projection_head",
          lifecycle: "exclusive_tournament_gate_before_any_match_lock_no_upgrades",
          waitMetrics: {
            globalWait: "tournament_advisory_gate_acquisition_ms",
            matchWait: "match_advisory_lock_acquisition_ms",
            projectionWait: "projection_head_row_lock_acquisition_ms"
          },
          lifecycleGate
        },
        database: {
          serverVersion: server.rows[0]?.version ?? "unknown",
          executionBoundary: "disposable_loopback_postgresql"
        },
        config,
        cumulative,
        appendOnly,
        comparison: {
          p95LatencyRatio: ratio(cumulative.latency.p95, appendOnly.latency.p95),
          p95GlobalWaitRatio: ratio(
            cumulative.globalWait.p95,
            appendOnly.globalWait.p95
          ),
          p95ProjectionWaitRatio: ratio(
            cumulative.projectionWait.p95,
            appendOnly.projectionWait.p95
          ),
          insertedRowRatio: ratio(cumulative.final.inserted, appendOnly.final.inserted),
          logicalByteRatio: ratio(
            cumulative.final.logicalBytes,
            appendOnly.final.logicalBytes
          ),
          relationByteRatio: ratio(
            cumulative.final.relationBytes,
            appendOnly.final.relationBytes
          )
        }
      };
      process.stdout.write(`\nLIVE_SCORING_BENCHMARK_RESULT ${JSON.stringify(report)}\n`);
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${ident(schema)} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  });
});

async function setup(pool: Pool, schema: string, config: Config): Promise<void> {
  const s = ident(schema);
  await pool.query(`CREATE SCHEMA ${s}`);
  await pool.query(`
    CREATE TABLE ${s}.cum_snapshot_events (
      snapshot_version integer NOT NULL,
      match_id integer NOT NULL,
      sequence integer NOT NULL,
      payload jsonb NOT NULL,
      PRIMARY KEY (snapshot_version, match_id, sequence)
    );
    CREATE TABLE ${s}.cum_match_heads (
      match_id integer PRIMARY KEY,
      match_version integer NOT NULL,
      event_count integer NOT NULL,
      score integer NOT NULL,
      payload jsonb NOT NULL
    );
    CREATE TABLE ${s}.cum_projection_matches (
      version integer NOT NULL,
      match_id integer NOT NULL,
      match_version integer NOT NULL,
      event_count integer NOT NULL,
      payload jsonb NOT NULL,
      PRIMARY KEY (version, match_id)
    );
    CREATE TABLE ${s}.cum_head (
      singleton boolean PRIMARY KEY CHECK (singleton),
      version integer NOT NULL
    );
    CREATE TABLE ${s}.append_events (
      match_id integer NOT NULL,
      sequence integer NOT NULL,
      event_id text NOT NULL UNIQUE,
      payload jsonb NOT NULL,
      PRIMARY KEY (match_id, sequence)
    );
    CREATE TABLE ${s}.append_checkpoints (
      match_id integer NOT NULL,
      match_version integer NOT NULL,
      event_count integer NOT NULL,
      score integer NOT NULL,
      payload jsonb NOT NULL,
      PRIMARY KEY (match_id, match_version)
    );
    CREATE TABLE ${s}.append_match_heads (
      match_id integer PRIMARY KEY,
      match_version integer NOT NULL,
      event_count integer NOT NULL,
      score integer NOT NULL
    );
    CREATE TABLE ${s}.append_projection_heads (
      version integer PRIMARY KEY,
      previous_version integer,
      changed_match_id integer,
      changed_match_version integer,
      payload jsonb NOT NULL
    );
    CREATE TABLE ${s}.append_changes (
      version integer NOT NULL REFERENCES ${s}.append_projection_heads(version),
      match_id integer NOT NULL,
      match_version integer NOT NULL,
      PRIMARY KEY (version, match_id),
      FOREIGN KEY (match_id, match_version)
        REFERENCES ${s}.append_checkpoints(match_id, match_version)
    );
    CREATE INDEX append_changes_pinned_idx
      ON ${s}.append_changes (match_id, version DESC) INCLUDE (match_version);
    CREATE TABLE ${s}.append_head (
      singleton boolean PRIMARY KEY CHECK (singleton),
      version integer NOT NULL REFERENCES ${s}.append_projection_heads(version)
    );
  `);
  await pool.query(`INSERT INTO ${s}.cum_head VALUES (true, 0)`);
  await pool.query(`
    INSERT INTO ${s}.append_projection_heads
      (version, previous_version, changed_match_id, changed_match_version, payload)
    VALUES (0, NULL, NULL, NULL, $1::jsonb)
  `, [JSON.stringify({ version: 0, matchCount: config.tournamentMatches })]);
  await pool.query(`INSERT INTO ${s}.append_head VALUES (true, 0)`);
  for (let matchId = 1; matchId <= config.tournamentMatches; matchId += 1) {
    const full = JSON.stringify({ matchId, score: 0, eventCount: 0, events: [] });
    const small = JSON.stringify({ matchId, score: 0, eventCount: 0 });
    await pool.query(`
      INSERT INTO ${s}.cum_match_heads VALUES ($1, 0, 0, 0, $2::jsonb)
    `, [matchId, full]);
    await pool.query(`
      INSERT INTO ${s}.cum_projection_matches VALUES (0, $1, 0, 0, $2::jsonb)
    `, [matchId, full]);
    await pool.query(`
      INSERT INTO ${s}.append_checkpoints VALUES ($1, 0, 0, 0, $2::jsonb)
    `, [matchId, small]);
    await pool.query(`
      INSERT INTO ${s}.append_match_heads VALUES ($1, 0, 0, 0)
    `, [matchId]);
    await pool.query(`INSERT INTO ${s}.append_changes VALUES (0, $1, 0)`, [matchId]);
  }
}

async function verifySharedGateBlocksExclusive(pool: Pool, schema: string) {
  const shared = await pool.connect();
  const exclusive = await pool.connect();
  const key = `${schema}:append:tournament`;
  try {
    await shared.query("BEGIN");
    await exclusive.query("BEGIN");
    await shared.query(
      "SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))",
      [key]
    );
    const whileShared = await exclusive.query<BooleanRow>(
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired",
      [key]
    );
    await shared.query("COMMIT");
    const afterRelease = await exclusive.query<BooleanRow>(
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired",
      [key]
    );
    await exclusive.query("ROLLBACK");
    return {
      sharedBlocksExclusive: whileShared.rows[0]?.acquired === false,
      exclusiveAcquiresAfterRelease: afterRelease.rows[0]?.acquired === true
    };
  } catch (error) {
    await rollback(shared);
    await rollback(exclusive);
    throw error;
  } finally {
    shared.release();
    exclusive.release();
  }
}

async function runDesign(
  pool: Pool,
  schema: string,
  config: Config,
  design: "cumulative" | "append"
) {
  const tables = design === "cumulative"
    ? ["cum_snapshot_events", "cum_match_heads", "cum_projection_matches", "cum_head"]
    : [
      "append_events", "append_checkpoints", "append_match_heads",
      "append_projection_heads", "append_changes", "append_head"
    ];
  const timing: Timings = {
    latency: [],
    globalWait: [],
    matchWait: [],
    projectionWait: []
  };
  let accepted = 0;
  let inserted = 0;
  let updated = 0;
  const initial = await sample(pool, schema, tables, accepted, inserted, updated);
  await Promise.all(
    Array.from({ length: config.activeMatches }, (_, index) => index + 1).map(
      async (matchId) => {
        for (let sequence = 1; sequence <= config.eventsPerActiveMatch; sequence += 1) {
          const result = design === "cumulative"
            ? await cumulativeCommand(pool, schema, config, matchId, sequence)
            : await appendCommand(pool, schema, config, matchId, sequence);
          accepted += 1;
          inserted += result.inserted;
          updated += result.updated;
          timing.latency.push(result.latency);
          timing.globalWait.push(result.globalWait);
          timing.matchWait.push(result.matchWait);
          timing.projectionWait.push(result.projectionWait);
        }
      }
    )
  );
  const concurrentVersion = await headVersion(pool, schema, `${design === "cumulative" ? "cum" : "append"}_head`);
  const concurrent = await sample(pool, schema, tables, accepted, inserted, updated);
  for (let offset = 1; offset <= config.longGameEvents; offset += 1) {
    const sequence = config.eventsPerActiveMatch + offset;
    const result = design === "cumulative"
      ? await cumulativeCommand(pool, schema, config, 1, sequence)
      : await appendCommand(pool, schema, config, 1, sequence);
    accepted += 1;
    inserted += result.inserted;
    updated += result.updated;
    timing.latency.push(result.latency);
    timing.globalWait.push(result.globalWait);
    timing.matchWait.push(result.matchWait);
    timing.projectionWait.push(result.projectionWait);
  }
  const finalVersion = await headVersion(pool, schema, `${design === "cumulative" ? "cum" : "append"}_head`);
  const final = await sample(pool, schema, tables, accepted, inserted, updated);
  const sql = pinnedSql(schema, design);
  const historicalCoherent = await coherent(
    pool, sql, concurrentVersion, config, false
  );
  const finalCoherent = await coherent(pool, sql, finalVersion, config, true);
  const readMeasurements: number[] = [];
  let readBytes = 0;
  for (let index = 0; index < config.pinnedReads; index += 1) {
    const started = performance.now();
    const read = await pool.query<PinnedRow>(sql, [finalVersion, config.tournamentMatches]);
    readMeasurements.push(performance.now() - started);
    readBytes = Buffer.byteLength(JSON.stringify(read.rows));
  }
  const indexNames = await explainIndexes(
    pool, sql, finalVersion, config.tournamentMatches
  );
  return {
    design: design === "cumulative" ? "cumulative_copy" : "append_only_checkpoint",
    acceptedCommands: accepted,
    concurrentProjectionVersion: concurrentVersion,
    finalProjectionVersion: finalVersion,
    latency: percentiles(timing.latency),
    globalWait: percentiles(timing.globalWait),
    matchWait: percentiles(timing.matchWait),
    projectionWait: percentiles(timing.projectionWait),
    exactPinnedRead: percentiles(readMeasurements),
    exactPinnedReadBytes: readBytes,
    indexNames,
    historicalCoherent,
    finalCoherent,
    initial,
    concurrent,
    final,
    logicalByteSlope: {
      concurrent: round((concurrent.logicalBytes - initial.logicalBytes) /
        (config.activeMatches * config.eventsPerActiveMatch)),
      longGame: round((final.logicalBytes - concurrent.logicalBytes) /
        config.longGameEvents)
    },
    doubling: {
      commandGrowth: ratio(final.accepted, concurrent.accepted),
      insertedRowGrowth: ratio(final.inserted, concurrent.inserted),
      targetMaximum: 2.2,
      passes: final.inserted / concurrent.inserted <= 2.2
    }
  };
}

async function cumulativeCommand(
  pool: Pool,
  schema: string,
  config: Config,
  matchId: number,
  sequence: number
): Promise<CommandResult> {
  const s = ident(schema);
  const started = performance.now();
  const client = await pool.connect();
  let globalWait = 0;
  let matchWait = 0;
  let projectionWait = 0;
  try {
    await client.query("BEGIN");
    let mark = performance.now();
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `${schema}:cum:tournament`
    ]);
    globalWait = performance.now() - mark;
    mark = performance.now();
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `${schema}:cum:match:${matchId}`
    ]);
    matchWait = performance.now() - mark;
    // Model deterministic command work only after both authoritative locks.
    await delay(client, config.inLockDelayMs);
    const head = await lockHead(client, `${s}.cum_match_heads`, matchId);
    requireSequence(head, sequence);
    const score = Number(head.score) + event(matchId, sequence, config).cupDelta;
    let copied = 0;
    if (Number(head.match_version) > 0) {
      const result = await client.query(`
        INSERT INTO ${s}.cum_snapshot_events
        SELECT $1, match_id, sequence, payload
        FROM ${s}.cum_snapshot_events
        WHERE snapshot_version = $2 AND match_id = $3
        ORDER BY sequence
      `, [sequence, head.match_version, matchId]);
      copied = result.rowCount ?? 0;
    }
    const item = event(matchId, sequence, config);
    await client.query(`
      INSERT INTO ${s}.cum_snapshot_events VALUES ($1, $2, $3, $4::jsonb)
    `, [sequence, matchId, sequence, JSON.stringify(item.payload)]);
    await client.query(`
      UPDATE ${s}.cum_match_heads
      SET match_version = $2::integer,
          event_count = $2::integer,
          score = $3::integer,
          payload = (
            SELECT jsonb_build_object(
              'matchId', $1::integer,
              'matchVersion', $2::integer,
              'eventCount', $2::integer,
              'score', $3::integer,
              'events', jsonb_agg(payload ORDER BY sequence)
            ) FROM ${s}.cum_snapshot_events
            WHERE snapshot_version = $2::integer
              AND match_id = $1::integer
          )
      WHERE match_id = $1::integer
        AND match_version = $2::integer - 1
    `, [matchId, sequence, score]);
    mark = performance.now();
    const version = await lockedVersion(client, `${s}.cum_head`);
    projectionWait = performance.now() - mark;
    const next = version + 1;
    const projected = await client.query(`
      INSERT INTO ${s}.cum_projection_matches
      SELECT $1, match_id, match_version, event_count, payload
      FROM ${s}.cum_match_heads ORDER BY match_id
    `, [next]);
    await client.query(`UPDATE ${s}.cum_head SET version = $1 WHERE singleton`, [next]);
    await client.query("COMMIT");
    return {
      latency: performance.now() - started,
      globalWait,
      matchWait,
      projectionWait,
      inserted: copied + 1 + (projected.rowCount ?? 0),
      updated: 2
    };
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }
}

async function appendCommand(
  pool: Pool,
  schema: string,
  config: Config,
  matchId: number,
  sequence: number
): Promise<CommandResult> {
  const s = ident(schema);
  const started = performance.now();
  const client = await pool.connect();
  let globalWait = 0;
  let matchWait = 0;
  let projectionWait = 0;
  try {
    await client.query("BEGIN");
    let mark = performance.now();
    await client.query(
      "SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))",
      [`${schema}:append:tournament`]
    );
    globalWait = performance.now() - mark;
    mark = performance.now();
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `${schema}:append:match:${matchId}`
    ]);
    matchWait = performance.now() - mark;
    // A lifecycle command takes the same tournament gate exclusively before
    // any match lock. Ordinary scoring holds it shared, without upgrades.
    await delay(client, config.inLockDelayMs);
    const head = await lockHead(client, `${s}.append_match_heads`, matchId);
    requireSequence(head, sequence);
    const item = event(matchId, sequence, config);
    const score = Number(head.score) + item.cupDelta;
    await client.query(`
      INSERT INTO ${s}.append_events VALUES ($1, $2, $3, $4::jsonb)
    `, [matchId, sequence, `m${matchId}-e${sequence}`, JSON.stringify(item.payload)]);
    await client.query(`
      INSERT INTO ${s}.append_checkpoints VALUES ($1, $2, $2, $3, $4::jsonb)
    `, [matchId, sequence, score, JSON.stringify({
      matchId, matchVersion: sequence, eventCount: sequence, score,
      phase: item.payload.phase, overtimeInstance: item.payload.overtimeInstance
    })]);
    await client.query(`
      UPDATE ${s}.append_match_heads
      SET match_version = $2, event_count = $2, score = $3
      WHERE match_id = $1 AND match_version = $2 - 1
    `, [matchId, sequence, score]);
    mark = performance.now();
    const current = await lockedVersion(client, `${s}.append_head`);
    projectionWait = performance.now() - mark;
    const next = current + 1;
    await client.query(`
      INSERT INTO ${s}.append_projection_heads
        (version, previous_version, changed_match_id, changed_match_version, payload)
      SELECT $1::integer, $2::integer, $3::integer, $4::integer,
             jsonb_build_object(
               'version', $1::integer,
               'previousVersion', $2::integer,
               'changedMatchId', $3::integer,
               'changedMatchVersion', $4::integer,
               'totalEvents', sum(event_count), 'matchCount', count(*)
             )
      FROM ${s}.append_match_heads
    `, [next, current, matchId, sequence]);
    await client.query(`INSERT INTO ${s}.append_changes VALUES ($1, $2, $3)`, [
      next, matchId, sequence
    ]);
    await client.query(`UPDATE ${s}.append_head SET version = $1 WHERE singleton`, [next]);
    await client.query("COMMIT");
    return {
      latency: performance.now() - started,
      globalWait,
      matchWait,
      projectionWait,
      inserted: 4,
      updated: 2
    };
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }
}

function pinnedSql(schema: string, design: "cumulative" | "append"): string {
  const s = ident(schema);
  if (design === "cumulative") {
    return `
      SELECT match_id, match_version, event_count, payload
      FROM ${s}.cum_projection_matches
      WHERE version = $1 AND match_id <= $2::integer
      ORDER BY match_id
    `;
  }
  return `
    WITH requested AS (
      SELECT version
      FROM ${s}.append_projection_heads
      WHERE version = $1
    ), pinned AS (
      SELECT target.match_id,
             (SELECT change.match_version FROM ${s}.append_changes change
              WHERE change.match_id = target.match_id
                AND change.version <= requested.version
              ORDER BY change.version DESC LIMIT 1) AS match_version
      FROM requested
      CROSS JOIN generate_series(1, $2::integer) target(match_id)
    )
    SELECT pinned.match_id, checkpoint.match_version,
           checkpoint.event_count,
           jsonb_build_object(
             'state', checkpoint.payload,
             'events', COALESCE(
               jsonb_agg(item.payload ORDER BY item.sequence)
                 FILTER (WHERE item.sequence IS NOT NULL), '[]'::jsonb
             )
           ) AS payload
    FROM pinned
    JOIN ${s}.append_checkpoints checkpoint
      ON checkpoint.match_id = pinned.match_id
     AND checkpoint.match_version = pinned.match_version
    LEFT JOIN ${s}.append_events item
      ON item.match_id = checkpoint.match_id
     AND item.sequence <= checkpoint.event_count
    GROUP BY pinned.match_id, checkpoint.match_version,
             checkpoint.event_count, checkpoint.payload
    ORDER BY pinned.match_id
  `;
}

async function coherent(
  pool: Pool,
  sql: string,
  version: number,
  config: Config,
  includesLongGame: boolean
): Promise<boolean> {
  const rows = await pool.query<PinnedRow>(sql, [version, config.tournamentMatches]);
  if (rows.rows.length !== config.tournamentMatches) return false;
  return rows.rows.every((row) => {
    const matchId = Number(row.match_id);
    const expected = matchId <= config.activeMatches ? config.eventsPerActiveMatch : 0;
    const withLong = expected + (includesLongGame && matchId === 1
      ? config.longGameEvents
      : 0);
    return Number(row.event_count) === withLong;
  });
}

async function explainIndexes(
  pool: Pool,
  sql: string,
  version: number,
  matchCount: number
): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL enable_seqscan = off");
    const result = await client.query<{ "QUERY PLAN": unknown }>(
      `EXPLAIN (FORMAT JSON) ${sql}`,
      [version, matchCount]
    );
    await client.query("ROLLBACK");
    const names = new Set<string>();
    visitPlan(result.rows[0]?.["QUERY PLAN"], names);
    return [...names].sort();
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }
}

function visitPlan(value: unknown, names: Set<string>): void {
  if (Array.isArray(value)) {
    value.forEach((item) => visitPlan(item, names));
  } else if (value !== null && typeof value === "object") {
    Object.entries(value).forEach(([key, item]) => {
      if (key === "Index Name" && typeof item === "string") names.add(item);
      else visitPlan(item, names);
    });
  }
}

async function sample(
  pool: Pool,
  schema: string,
  tables: readonly string[],
  accepted: number,
  inserted: number,
  updated: number
): Promise<Sample> {
  let rows = 0;
  let logicalBytes = 0;
  let relationBytes = 0;
  for (const table of tables) {
    const qualified = `${ident(schema)}.${ident(table)}`;
    const values = await pool.query<{ rows: string; bytes: string }>(`
      SELECT count(*)::text AS rows,
             COALESCE(sum(pg_column_size(item)), 0)::text AS bytes
      FROM ${qualified} item
    `);
    rows += Number(values.rows[0]?.rows ?? 0);
    logicalBytes += Number(values.rows[0]?.bytes ?? 0);
    const relation = await pool.query<{ bytes: string }>(
      "SELECT pg_total_relation_size($1::regclass)::text AS bytes",
      [`${schema}.${table}`]
    );
    relationBytes += Number(relation.rows[0]?.bytes ?? 0);
  }
  return { accepted, inserted, updated, rows, logicalBytes, relationBytes };
}

async function lockHead(
  client: PoolClient,
  table: string,
  matchId: number
): Promise<HeadRow> {
  const result = await client.query<HeadRow>(
    `SELECT * FROM ${table} WHERE match_id = $1 FOR UPDATE`,
    [matchId]
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Benchmark match head is missing.");
  return row;
}

async function lockedVersion(client: PoolClient, table: string): Promise<number> {
  const result = await client.query<VersionRow>(
    `SELECT version FROM ${table} WHERE singleton FOR UPDATE`
  );
  return Number(result.rows[0]?.version);
}

async function headVersion(pool: Pool, schema: string, table: string): Promise<number> {
  const result = await pool.query<VersionRow>(
    `SELECT version FROM ${ident(schema)}.${ident(table)} WHERE singleton`
  );
  return Number(result.rows[0]?.version);
}

function requireSequence(head: HeadRow, sequence: number): void {
  if (Number(head.event_count) !== sequence - 1) {
    throw new Error(`Command ${sequence} does not extend its match head.`);
  }
}

function event(matchId: number, sequence: number, config: Config) {
  const overtime = sequence > config.eventsPerActiveMatch;
  const overtimeInstance = overtime
    ? Math.ceil((sequence - config.eventsPerActiveMatch) / config.overtimeSpan)
    : 0;
  const make = sequence % 3 !== 0;
  const cupDelta = make ? (sequence % 11 === 0 ? 2 : 1) : 0;
  const token = `${matchId.toString(36)}${sequence.toString(36)}-`;
  return {
    cupDelta,
    payload: {
      eventId: `m${matchId}-e${sequence}`,
      matchId,
      sequence,
      playerSlot: (sequence - 1) % 2 + 1,
      outcome: make ? "make" : "miss",
      cupDelta,
      phase: overtime ? "overtime" : "normal_play",
      overtimeInstance,
      padding: token.repeat(24).slice(0, 96)
    }
  };
}

async function delay(client: PoolClient, milliseconds: number): Promise<void> {
  if (milliseconds > 0) {
    await client.query("SELECT pg_sleep($1::double precision / 1000.0)", [milliseconds]);
  }
}

function percentiles(values: readonly number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  const at = (value: number) => sorted[Math.max(0, Math.ceil(sorted.length * value) - 1)];
  return {
    minimum: round(sorted[0]),
    p50: round(at(0.50)),
    p95: round(at(0.95)),
    p99: round(at(0.99)),
    maximum: round(sorted[sorted.length - 1])
  };
}

function readConfig(): Config {
  return {
    tournamentMatches: positive("LIVE_SCORING_BENCHMARK_TOURNAMENT_MATCHES", 63),
    activeMatches: positive("LIVE_SCORING_BENCHMARK_ACTIVE_MATCHES", 8),
    eventsPerActiveMatch: positive("LIVE_SCORING_BENCHMARK_EVENTS_PER_MATCH", 8),
    longGameEvents: positive("LIVE_SCORING_BENCHMARK_LONG_GAME_EVENTS", 64),
    overtimeSpan: positive("LIVE_SCORING_BENCHMARK_OVERTIME_SPAN", 16),
    pinnedReads: positive("LIVE_SCORING_BENCHMARK_PINNED_READS", 12),
    inLockDelayMs: nonnegative("LIVE_SCORING_BENCHMARK_IN_LOCK_DELAY_MS", 0)
  };
}

function guardDatabase(value: string): void {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("Benchmark requires a PostgreSQL protocol.");
  }
  if (url.search !== "") {
    throw new Error("Benchmark database URL must not contain query overrides.");
  }
  if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname)) {
    throw new Error("Benchmark requires a loopback PostgreSQL host.");
  }
  const name = decodeURIComponent(url.pathname.replace(/^\//u, ""));
  if (
    name === "" || name.includes("/") ||
    !/(?:^|[_-])(?:test|bench|qualification|rehearsal)(?:[_-]|$)/iu.test(name) ||
    ["postgres", "template0", "template1", "ruski_report"].includes(name.toLowerCase())
  ) {
    throw new Error("Benchmark requires an explicitly disposable database.");
  }
}

function schemaName(): string {
  return `live_scoring_bench_${process.pid}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

function ident(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(value)) throw new Error("Unsafe SQL identifier.");
  return `"${value}"`;
}

function positive(name: string, fallback: number): number {
  const value = process.env[name];
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} is invalid.`);
  return parsed;
}

function nonnegative(name: string, fallback: number): number {
  const value = process.env[name];
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 1_000) {
    throw new Error(`${name} is invalid.`);
  }
  return parsed;
}

function ratio(numerator: number, denominator: number): number {
  return round(numerator / Math.max(denominator, Number.EPSILON));
}

function round(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) throw new Error("Invalid metric.");
  return Number(value.toFixed(3));
}

async function rollback(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the benchmark failure.
  }
}
