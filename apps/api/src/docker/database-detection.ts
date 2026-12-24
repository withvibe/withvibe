import { readFile } from "fs/promises";
import path from "path";
import { parse as parseYaml } from "yaml";

export type DbEngine = "postgres" | "mysql";

export type DetectedDatabase = {
  service: string;
  engine: DbEngine;
  internalPort: number;
  publishedPort: number | null;
  user: string;
  password: string;
  database: string;
};

type ComposeService = {
  image?: string;
  environment?: Record<string, unknown> | string[];
  ports?: Array<string | number | { published?: number | string; target?: number | string }>;
};

type ComposeFile = {
  services?: Record<string, ComposeService>;
};

// Matches the family in the image reference. Registry prefix and tag are stripped first.
// postgres images: postgres, postgresql, pgvector/pgvector, timescale/timescaledb, supabase/postgres, bitnami/postgresql
// mysql images: mysql, mariadb, bitnami/mysql, bitnami/mariadb, percona
const POSTGRES_IMAGE_RE = /(^|\/)(postgres(ql)?|timescaledb|pgvector)(\b|$)/i;
const MYSQL_IMAGE_RE = /(^|\/)(mysql|mariadb|percona)(\b|$)/i;

const DEFAULT_PORTS: Record<DbEngine, number> = { postgres: 5432, mysql: 3306 };

function classifyImage(image: string | undefined): DbEngine | null {
  if (!image) return null;
  const repo = image.split(":")[0];
  if (POSTGRES_IMAGE_RE.test(repo)) return "postgres";
  if (MYSQL_IMAGE_RE.test(repo)) return "mysql";
  return null;
}

function normalizeEnv(env: ComposeService["environment"]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  if (Array.isArray(env)) {
    for (const entry of env) {
      if (typeof entry !== "string") continue;
      const eq = entry.indexOf("=");
      if (eq === -1) continue;
      out[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return out;
  }
  for (const [k, v] of Object.entries(env)) {
    if (v == null) continue;
    out[k] = String(v);
  }
  return out;
}

// Picks the host-published port bound to the engine's default internal port.
// Returns null if no host mapping exists (DB only reachable inside the compose network).
function findPublishedPort(ports: ComposeService["ports"], internalPort: number): number | null {
  if (!ports) return null;
  for (const p of ports) {
    if (typeof p === "number") {
      if (p === internalPort) return p;
      continue;
    }
    if (typeof p === "string") {
      // Formats: "5432", "5433:5432", "127.0.0.1:5433:5432", "5433:5432/tcp"
      const clean = p.split("/")[0];
      const parts = clean.split(":");
      const target = Number(parts[parts.length - 1]);
      const published = Number(parts.length > 1 ? parts[parts.length - 2] : parts[0]);
      if (target === internalPort && Number.isFinite(published)) return published;
      continue;
    }
    if (p && typeof p === "object") {
      const target = Number(p.target);
      const published = Number(p.published);
      if (target === internalPort && Number.isFinite(published)) return published;
    }
  }
  return null;
}

function buildPostgres(service: string, env: Record<string, string>, ports: ComposeService["ports"]): DetectedDatabase {
  const user = env.POSTGRES_USER || "postgres";
  // POSTGRES_DB defaults to POSTGRES_USER per the official image.
  const database = env.POSTGRES_DB || user;
  const password = env.POSTGRES_PASSWORD || "";
  const internalPort = DEFAULT_PORTS.postgres;
  return {
    service,
    engine: "postgres",
    internalPort,
    publishedPort: findPublishedPort(ports, internalPort),
    user,
    password,
    database,
  };
}

function buildMysql(service: string, env: Record<string, string>, ports: ComposeService["ports"]): DetectedDatabase {
  // MySQL/MariaDB: MYSQL_USER + MYSQL_PASSWORD create an additional user; if absent, root is the only login.
  // Prefer the non-root user when provided since root often isn't allowed over TCP.
  const hasAppUser = Boolean(env.MYSQL_USER || env.MARIADB_USER);
  const user = hasAppUser ? env.MYSQL_USER || env.MARIADB_USER || "root" : "root";
  const password = hasAppUser
    ? env.MYSQL_PASSWORD || env.MARIADB_PASSWORD || ""
    : env.MYSQL_ROOT_PASSWORD || env.MARIADB_ROOT_PASSWORD || "";
  const database = env.MYSQL_DATABASE || env.MARIADB_DATABASE || "";
  const internalPort = DEFAULT_PORTS.mysql;
  return {
    service,
    engine: "mysql",
    internalPort,
    publishedPort: findPublishedPort(ports, internalPort),
    user,
    password,
    database,
  };
}

/**
 * `${VAR}` / `${VAR:-default}` / `$VAR`, the forms docker compose interpolates.
 */
const COMPOSE_VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * Resolve compose variable references the way docker compose does, against the
 * env file that sits beside the compose file.
 *
 * Without this, a template-driven compose (`POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}`)
 * is detected with the literal `"${POSTGRES_PASSWORD}"` as its password. That
 * value is then shown as the connection hint, and anyone who copies it into the
 * DB viewer gets "password authentication failed" — the credential looks right
 * and cannot possibly work.
 *
 * An unresolvable reference falls back to its compose default, then to the empty
 * string: the same thing compose does, and better than surfacing `${...}` as if
 * it were a password.
 */
export function resolveComposeValue(value: string, variables: Record<string, string>): string {
  return value.replace(COMPOSE_VAR_RE, (_match, braced, fallback, bare) => {
    const key = braced ?? bare;
    const resolved = variables[key];
    if (resolved !== undefined && resolved !== "") return resolved;
    return fallback ?? "";
  });
}

/** Parse a docker `.env` file: `KEY=value`, `#` comments, optional quotes. */
export function parseEnvFile(source: string): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const rawLine of source.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1);
    }
    variables[key] = value;
  }
  return variables;
}

export function detectDatabasesFromCompose(
  yamlSource: string,
  variables: Record<string, string> = {}
): DetectedDatabase[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(yamlSource);
  } catch {
    return [];
  }
  const services = (parsed as ComposeFile)?.services;
  if (!services || typeof services !== "object") return [];

  const detected: DetectedDatabase[] = [];
  for (const [name, svc] of Object.entries(services)) {
    if (!svc || typeof svc !== "object") continue;
    const engine = classifyImage(svc.image);
    if (!engine) continue;
    const env = normalizeEnv(svc.environment);
    // Resolve before building, so a credential is the value compose would
    // actually pass the container — not the placeholder that produced it.
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === "string") env[key] = resolveComposeValue(value, variables);
    }
    detected.push(engine === "postgres" ? buildPostgres(name, env, svc.ports) : buildMysql(name, env, svc.ports));
  }
  return detected;
}

export async function detectDatabasesFromFile(composePath: string): Promise<DetectedDatabase[]> {
  try {
    const source = await readFile(composePath, "utf-8");
    // docker compose reads `.env` from the compose file's directory; so must we,
    // or every templated credential is detected as its own placeholder.
    const envPath = path.join(path.dirname(composePath), ".env");
    const variables = await readFile(envPath, "utf-8")
      .then(parseEnvFile)
      .catch(() => ({}) as Record<string, string>);
    return detectDatabasesFromCompose(source, variables);
  } catch {
    return [];
  }
}
