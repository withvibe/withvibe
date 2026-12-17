#!/usr/bin/env node
// Real product with a NEW persisted local database. No fixtures, existing DB,
// env file imports, cloud provisioning or authentication bypass.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { randomBytes, randomUUID } from "node:crypto";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = "/opt/homebrew/opt/postgresql@16/bin";
for (const name of ["initdb", "pg_ctl", "psql"]) if (!existsSync(path.join(bin, name))) throw new Error("Local PostgreSQL 16 binaries are required; no DB was touched");
const directory = mkdtempSync(path.join(tmpdir(), "withvibe-product-dev-"));
const data = path.join(directory, "postgres"); const socket = path.join(directory, "socket"); mkdirSync(socket);
const repos = path.join(directory, "repos"); mkdirSync(repos);
const databaseUrl = `postgresql://withvibe_dev@localhost/postgres?host=${encodeURIComponent(socket)}&port=55441`;
// Preserve ordinary execution paths but discard inherited app/database/cloud
// configuration. Credentials are never copied from a customer's connection.
const env = Object.fromEntries(["PATH", "HOME", "SHELL", "TMPDIR", "LANG", "TERM"].filter(k => process.env[k]).map(k => [k, process.env[k]]));
Object.assign(env, { DATABASE_URL: databaseUrl, PGHOST: socket, PGPORT: "55441", PGUSER: "withvibe_dev", PGDATABASE: "postgres",
  WITHVIBE_ISOLATED_DEV: "true", DOTENV_CONFIG_PATH: path.join(directory, "empty.env"), NODE_ENV: "development",
  INTERNAL_JWT_SECRET: randomBytes(48).toString("hex"), COMPUTE_LIFECYCLE_RELAY_SECRET: randomBytes(48).toString("hex"),
  WITHVIBE_DEPLOYMENT_ID: `isolated-dev-${randomUUID()}`, API_HOST: "127.0.0.1", API_PORT: "4001", API_BASE_URL: "http://127.0.0.1:4001",
  API_PUBLIC_URL: "http://127.0.0.1:4001", WEB_PUBLIC_URL: "http://localhost:3001", REPO_BASE_DIR: repos,
  COOKIE_SECURE: "false", SAAS_MODE: "true", DEMO_MODE: "false", CLOUD_STRIPE_TEST_ENABLED: "true",
  CLOUD_MANAGED_COMPUTE_ENABLED: "true", COMPUTE_RUNTIME_OBSERVATIONS_ENABLED: "true", COMPUTE_RELIABLE_LIFECYCLE_ENABLED: "true",
  AWS_EC2_METADATA_DISABLED: "true", LOG_LEVEL: "warn" });
writeFileSync(env.DOTENV_CONFIG_PATH, "", { mode: 0o600 });
writeFileSync(path.join(directory, "operator-env.json"), JSON.stringify(env, null, 2), { mode: 0o600 });
writeFileSync(path.join(directory, "ISOLATED_PRODUCT_DATABASE"), "New empty WithVibe development database. Preserve data; never target an existing DATABASE_URL.\n");
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { cwd: root, env, stdio: "pipe", ...options });
run(path.join(bin, "initdb"), ["-D", data, "-U", "withvibe_dev", "-A", "trust", "--no-locale", "--encoding=UTF8"]);
run(path.join(bin, "pg_ctl"), ["-D", data, "-l", path.join(directory, "postgres.log"), "-o", `-k ${socket} -h '' -p 55441`, "-w", "start"]);
const schema = path.join(root, "packages/db/prisma/schema.prisma");
const configModule = createRequire(path.join(root, "packages/db/package.json")).resolve("prisma/config");
const config = path.join(directory, "prisma.config.mjs");
writeFileSync(config, `import {defineConfig} from ${JSON.stringify(pathToFileURL(configModule).href)}; export default defineConfig({schema:${JSON.stringify(schema)},datasource:{url:process.env.DATABASE_URL}});\n`);
const sql = path.join(directory, "schema.sql");
run("pnpm", ["exec", "prisma", "migrate", "diff", "--config", config, "--from-empty", "--to-schema", schema, "--script", "--output", sql], { cwd: path.join(root, "packages/db") });
const psql = file => run(path.join(bin, "psql"), ["-v", "ON_ERROR_STOP=1", "-f", file]);
psql(sql);
// Preserve checks that Prisma cannot represent, from their reviewed SQL.
const checks = ["20261016-runtime-observations.sql", "20261016-lifecycle-budget.sql"].flatMap(file =>
  readFileSync(path.join(root, "packages/db/prisma/changes", file), "utf8").match(/ALTER TABLE "[^"]+" ADD CONSTRAINT "[^"]+"\s+CHECK[\s\S]*?;/g) ?? []);
if (checks.length !== 5) throw new Error("Expected five reviewed accounting checks; keep the fresh DB isolated for inspection");
const checkSql = path.join(directory, "checks.sql"); writeFileSync(checkSql, checks.join("\n")); psql(checkSql);
psql(path.join(root, "apps/api/src/cloud/billing/stripe/stripe-test-schema.sql"));
psql(path.join(root, "apps/api/src/cloud/billing/stripe/stripe-reconciliation-schema.sql"));
run("pnpm", ["exec", "prisma", "generate", "--config", config], { cwd: path.join(root, "packages/db") });
run("pnpm", ["--filter", "@withvibe/db", "exec", "tsc", "-p", "tsconfig.json"]);
console.log(`Isolated product database created and schema applied: ${directory}`);
console.log("No existing database or cloud resources were modified.");
// Keep the database persisted after app shutdown; pg_ctl instructions are in
// the private local directory. Children bind local development ports only.
writeFileSync(path.join(directory, "restart.mjs"), `import {spawn} from 'node:child_process'; import {readFileSync} from 'node:fs'; const env=JSON.parse(readFileSync(${JSON.stringify(path.join(directory, "operator-env.json"))},'utf8')); spawn('pnpm',['exec','ts-node','-r','tsconfig-paths/register','src/main.ts'],{cwd:${JSON.stringify(path.join(root,"apps/api"))},env,stdio:'inherit'}); spawn('pnpm',['exec','next','dev','--port','3001','--hostname','127.0.0.1'],{cwd:${JSON.stringify(path.join(root,"apps/web"))},env,stdio:'inherit'});\n`);
const api = spawn("pnpm", ["exec", "ts-node", "-r", "tsconfig-paths/register", "src/main.ts"], { cwd: path.join(root, "apps/api"), env, stdio: "inherit" });
const web = spawn("pnpm", ["exec", "next", "dev", "--port", "3001", "--hostname", "127.0.0.1"], { cwd: path.join(root, "apps/web"), env, stdio: "inherit" });
process.on("SIGINT", () => { api.kill("SIGINT"); web.kill("SIGINT"); process.exit(); });
process.on("SIGTERM", () => { api.kill("SIGTERM"); web.kill("SIGTERM"); process.exit(); });
console.log("Actual WithVibe product: http://localhost:3001/register (new local account, real authentication)");
