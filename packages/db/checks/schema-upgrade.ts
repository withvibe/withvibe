import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";

/**
 * What a self-hoster's upgrade actually does to their data.
 *
 * `prisma db push` reconciles the database to schema.prisma *without asking*
 * (apps/api/docker-entrypoint.sh runs it at container start, non-interactively,
 * with no --accept-data-loss). So a field deleted from the schema is a column
 * dropped from a live database and the data goes with it, and a rename is a
 * drop plus an add. A diff cannot tell you which of those happened; only
 * running the push against a populated baseline can.
 *
 * The harness (scripts/check-schema-upgrade.mjs) has already:
 *   1. built a throwaway cluster and applied the BASELINE schema (a release tag),
 *   2. snapshotted its columns + enum members to `WITHVIBE_UPGRADE_SNAPSHOT`,
 *   3. seeded one of each core row,
 *   4. run `prisma db push` with the CURRENT schema on top.
 *
 * This file asserts on the wreckage. It is the difference between "the diff
 * looks additive" and "an install survives".
 */

const socket = process.env.WITHVIBE_ISOLATED_TEST_SOCKET;
if (!socket || !socket.includes("wv-upgrade-pg-") || !socket.endsWith("/socket")) {
  throw new Error("Only the disposable test harness may run this check");
}
const snapshotPath = process.env.WITHVIBE_UPGRADE_SNAPSHOT;
if (!snapshotPath) throw new Error("Harness must supply WITHVIBE_UPGRADE_SNAPSHOT");

type Snapshot = { baseline: string; columns: string[]; enums: string[] };
const before: Snapshot = JSON.parse(readFileSync(snapshotPath, "utf-8"));

const pool = new pg.Pool({ host: socket, port: 55441, user: "withvibe_test", database: "postgres", max: 4 });
const all = async (sql: string): Promise<string[]> =>
  (await pool.query<{ v: string }>(sql)).rows.map((r) => r.v);

try {
  const COLUMNS = `select table_name||'.'||column_name as v from information_schema.columns where table_schema='public' order by 1`;
  const ENUMS = `select t.typname||':'||e.enumlabel as v from pg_type t join pg_enum e on e.enumtypid=t.oid order by 1`;

  const columns = await all(COLUMNS);
  const enums = await all(ENUMS);

  // ── 1. Nothing the baseline had may have vanished ──────────────────────
  // Dropped column = silent data loss on every install that upgrades.
  const lostColumns = before.columns.filter((c) => !columns.includes(c));
  assert.deepEqual(lostColumns, [], `columns present at ${before.baseline} were dropped by the upgrade`);

  // Removing a Prisma enum member is the quiet version of the same thing: the
  // push fails outright while rows still hold the value.
  const lostEnums = before.enums.filter((e) => !enums.includes(e));
  assert.deepEqual(lostEnums, [], `enum members present at ${before.baseline} were removed by the upgrade`);

  // A column count that only grows is the shape we want; assert the direction
  // so a rename (drop + add, net zero) can't slip past the set comparison.
  assert.ok(columns.length >= before.columns.length, "column count shrank across the upgrade");

  // ── 2. The seeded rows are still there ─────────────────────────────────
  // Not just the tables — the rows. `db push` dropping and recreating a table
  // would satisfy every column assertion above and still lose everything.
  for (const table of ["User", "Workspace", "WorkspaceMember", "Env", "EnvTemplate"]) {
    const [count] = await all(`select count(*)::text as v from "${table}"`);
    assert.equal(count, "1", `the seeded ${table} row did not survive the upgrade`);
  }

  // The env's own payload, not merely its id — composeFile is the thing a
  // running environment is rebuilt from.
  const [compose] = await all(`select "composeFile" as v from "Env" where id='env_upgrade_fixture'`);
  assert.equal(compose, "services: {web: {image: node}}", "the existing env's compose file was altered");
  const [template] = await all(`select "templateId" as v from "Env" where id='env_upgrade_fixture'`);
  assert.equal(template, "tpl_upgrade_fixture", "the existing env lost its template relation");

  // ── 3. New columns must describe the OLD behaviour ─────────────────────
  // An additive column is only safe if its default leaves an existing row
  // doing exactly what it did before. `local` compute and `byoc` are the
  // pre-change behaviour; anything else silently re-targets a live env.
  const defaults: Array<[string, string, string, string]> = [
    ["Env", "computeTarget", "env_upgrade_fixture", "local"],
    ["Env", "fargateDestination", "env_upgrade_fixture", "byoc"],
    ["Workspace", "defaultComputeTarget", "ws_upgrade_fixture", "local"],
  ];
  for (const [table, column, id, expected] of defaults) {
    const [value] = await all(`select "${column}"::text as v from "${table}" where id='${id}'`);
    assert.equal(value, expected, `${table}.${column} must default to the pre-upgrade behaviour`);
  }

  // Opt-in columns must be empty, not invented. A non-null here means the
  // upgrade decided something on the operator's behalf.
  for (const column of ["serviceSpec", "specSecrets", "managedSizeId", "fargateTaskArn", "lastActivityAt"]) {
    const [value] = await all(`select coalesce("${column}"::text,'<null>') as v from "Env" where id='env_upgrade_fixture'`);
    assert.equal(value, "<null>", `Env.${column} must be null for an env that predates it`);
  }

  // Per-user GitHub identity is newly resolved user → workspace. An existing
  // user has none, which is the case git.service.ts must keep handling via the
  // workspace token rather than refusing.
  for (const column of ["githubToken", "githubLogin", "githubUserId"]) {
    const [value] = await all(`select coalesce("${column}"::text,'<null>') as v from "User" where id='usr_upgrade_fixture'`);
    assert.equal(value, "<null>", `User.${column} must be null for a user who predates it`);
  }

  console.log(
    `schema upgrade ${before.baseline} → working tree: ok ` +
      `(${before.columns.length} → ${columns.length} columns, 0 dropped; ` +
      `${before.enums.length} → ${enums.length} enum members, 0 removed; 5/5 seeded rows intact)`
  );
} finally {
  await pool.end();
}
