#!/usr/bin/env node
// Proves that a self-hoster's `prisma db push` upgrade preserves their data.
//
// Always creates its OWN temp Postgres cluster. Never reads DATABASE_URL or
// targets an existing server. Local binaries required; no downloads/containers.
//
//   node scripts/check-schema-upgrade.mjs            # vs last release tag
//   node scripts/check-schema-upgrade.mjs v0.4.8     # vs an explicit baseline
//
// The baseline is a git ref, so this stays correct for every future release
// without being rewritten: it always asks "does the upgrade from the last
// shipped schema to this working tree destroy anything?"
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = process.env.WITHVIBE_TEST_PG_BIN ?? "/opt/homebrew/opt/postgresql@16/bin";
for (const name of ["initdb", "pg_ctl", "psql"]) {
  if (!existsSync(path.join(bin, name))) {
    throw new Error("Set WITHVIBE_TEST_PG_BIN to local Postgres binaries; no database was touched");
  }
}

const PORT = "55441";
const temp = mkdtempSync(path.join(tmpdir(), "wv-upgrade-pg-"));
const data = path.join(temp, "data");
const socket = path.join(temp, "socket");
mkdirSync(socket);

const env = {
  ...process.env,
  // Nothing in this run may reach a real database, including via Prisma config.
  DATABASE_URL: "postgresql://unused:unused@127.0.0.1:1/unused",
  PGHOST: socket, PGPORT: PORT, PGUSER: "withvibe_test", PGDATABASE: "postgres",
  PGSERVICE: "", PGOPTIONS: "",
  // macOS: the postmaster refuses to start ("became multithreaded during
  // startup") unless the locale is pinned to something it can resolve.
  LC_ALL: "C", LANG: "C",
  WITHVIBE_ISOLATED_TEST_SOCKET: socket,
};
for (const key of ["PGSERVICE", "PGSERVICEFILE", "PGPASSFILE", "PGPASSWORD"]) delete env[key];

const run = (cmd, args, options = {}) =>
  execFileSync(cmd, args, { cwd: root, env, stdio: "pipe", ...options });
const psqlValue = (sql) =>
  run(path.join(bin, "psql"), ["-h", socket, "-p", PORT, "-U", "withvibe_test", "-d", "postgres", "-At", "-c", sql])
    .toString().trim();
const psqlFile = (file) =>
  run(path.join(bin, "psql"), ["-h", socket, "-p", PORT, "-U", "withvibe_test", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-f", file]);

// A baseline is a release tag by default — the schema installs in the field
// are actually running, rather than whatever main happens to hold.
const baselineRef =
  process.argv[2] ?? run("git", ["describe", "--tags", "--abbrev=0"]).toString().trim();

// Prisma 7 keeps the datasource out of the schema, so every invocation needs a
// config. Point it at the throwaway socket and never at the repo's own config
// (which loads the real apps/api/.env).
const prismaConfig = createRequire(path.join(root, "packages/db/package.json")).resolve("prisma/config");
const writeConfig = (file, schema, url) => {
  writeFileSync(
    file,
    `import { defineConfig } from ${JSON.stringify(pathToFileURL(prismaConfig).href)};\n` +
      `export default defineConfig({schema:${JSON.stringify(schema)},datasource:{url:${JSON.stringify(url)}}});\n`
  );
  return file;
};
const unused = "postgresql://unused:unused@127.0.0.1:1/unused";
// Unix-socket form: the `host` query param selects the socket dir, and the
// port must still be explicit or Prisma assumes 5432. (Same semantics
// plugin-postgres.service.ts reads, which is why it honours `?host=`/`?port=`.)
const live = `postgresql://withvibe_test@localhost:${PORT}/postgres?host=${socket}`;

let started = false;
try {
  run(path.join(bin, "initdb"), ["-D", data, "-U", "withvibe_test", "-A", "trust", "--no-locale", "--encoding=UTF8"]);
  run(path.join(bin, "pg_ctl"), ["-D", data, "-l", path.join(temp, "postgres.log"),
    "-o", `-F -k ${socket} -h '' -p ${PORT}`, "-w", "start"]);
  started = true;

  // ── 1. Stand up the baseline schema, exactly as shipped ────────────────
  const baselineSchema = path.join(temp, "baseline.prisma");
  writeFileSync(baselineSchema, run("git", ["show", `${baselineRef}:packages/db/prisma/schema.prisma`]));
  const baselineSql = path.join(temp, "baseline.sql");
  const diffConfig = writeConfig(path.join(temp, "diff.config.mjs"), baselineSchema, unused);
  run("pnpm", ["exec", "prisma", "migrate", "diff", "--config", diffConfig,
    "--from-empty", "--to-schema", baselineSchema, "--script", "--output", baselineSql],
    { cwd: path.join(root, "packages/db") });
  psqlFile(baselineSql);
  console.log(`baseline ${baselineRef} applied`);

  // ── 2. Snapshot it, so "nothing was dropped" is checkable afterwards ───
  const snapshot = path.join(temp, "snapshot.json");
  const list = (sql) => psqlValue(sql).split("\n").map((s) => s.trim()).filter(Boolean);
  writeFileSync(snapshot, JSON.stringify({
    baseline: baselineRef,
    columns: list(`select table_name||'.'||column_name from information_schema.columns where table_schema='public' order by 1`),
    enums: list(`select t.typname||':'||e.enumlabel from pg_type t join pg_enum e on e.enumtypid=t.oid order by 1`),
  }));

  // ── 3. Populate it like a real install ─────────────────────────────────
  // Raw SQL, not the generated client: the client is built from the CURRENT
  // schema and would reference columns the baseline does not have yet. Only
  // the long-stable required columns are named, so this survives most
  // baselines; if a future baseline adds a required column, this INSERT is
  // where it surfaces — loudly, which is correct.
  const seed = path.join(temp, "seed.sql");
  writeFileSync(seed, `
    INSERT INTO "User" (id, email, name, "passwordHash")
      VALUES ('usr_upgrade_fixture', 'operator@fixture.invalid', 'Operator', 'x');
    INSERT INTO "Workspace" (id, name) VALUES ('ws_upgrade_fixture', 'Upgrade fixture');
    INSERT INTO "WorkspaceMember" (id, "workspaceId", "userId", role)
      VALUES ('wm_upgrade_fixture', 'ws_upgrade_fixture', 'usr_upgrade_fixture', 'admin');
    INSERT INTO "EnvTemplate" (id, "workspaceId", slug, name, "composeFile", variables, "updatedAt")
      VALUES ('tpl_upgrade_fixture', 'ws_upgrade_fixture', 'node-app', 'Node app',
              'services: {web: {image: node}}', '[]'::jsonb, now());
    INSERT INTO "Env" (id, "workspaceId", title, "createdById", "composeFile", "templateId")
      VALUES ('env_upgrade_fixture', 'ws_upgrade_fixture', 'Existing env', 'usr_upgrade_fixture',
              'services: {web: {image: node}}', 'tpl_upgrade_fixture');
  `);
  psqlFile(seed);

  // ── 4. The upgrade, run the way the container runs it ──────────────────
  // docker-entrypoint.sh: `prisma db push`, no --accept-data-loss, no TTY.
  // If this change needed to destroy something, push refuses here and the
  // operator's container crash-loops instead of losing rows — so a non-zero
  // exit is the finding, not a flaky test.
  const headSchema = path.join(root, "packages/db/prisma/schema.prisma");
  const pushConfig = writeConfig(path.join(temp, "push.config.mjs"), headSchema, live);
  let push;
  try {
    push = run("pnpm", ["exec", "prisma", "db", "push", "--config", pushConfig],
      { cwd: path.join(root, "packages/db"), stdio: "pipe", input: "" }).toString();
  } catch (err) {
    const out = `${err.stdout?.toString() ?? ""}${err.stderr?.toString() ?? ""}`;
    throw new Error(
      `db push refused to upgrade a populated ${baselineRef} database — a self-hoster's ` +
      `container would abort on boot (apps/api/docker-entrypoint.sh).\n${out}`
    );
  }
  if (/--accept-data-loss|data loss|will be dropped/i.test(push)) {
    throw new Error(`db push reported data loss upgrading from ${baselineRef}:\n${push}`);
  }
  console.log("db push applied the upgrade without requesting data loss");

  // ── 5. Assert on the result ────────────────────────────────────────────
  const output = run("pnpm", ["--filter", "@withvibe/db", "exec", "tsx", "checks/schema-upgrade.ts"],
    { env: { ...env, WITHVIBE_UPGRADE_SNAPSHOT: snapshot } });
  process.stdout.write(output);
} catch (err) {
  // This cluster contains fixture data only. Never print inherited env values.
  console.error("Schema upgrade check failed:", err.stderr?.toString() ?? err.message);
  process.exitCode = 1;
} finally {
  if (started) run(path.join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "-w", "stop"]);
  console.log(`Isolated fixture cluster stopped; diagnostic files retained at ${temp}`);
}
