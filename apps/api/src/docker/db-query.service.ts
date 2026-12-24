import { Injectable } from "@nestjs/common";
import { z } from "zod";
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { execFile } from "child_process";
import { promisify } from "util";
import { PrismaService } from "../prisma/prisma.service";
import { ContainerStatus } from "../compute/container-status";
import { composeProjectName } from "./compose-naming";
import type { DetectedDatabase } from "./database-detection";
import type { McpServerSpec, McpToolDescriptor } from "../mcp-bridge/mcp-tool-types";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";

const exec = promisify(execFile);

/** SQL output past this is truncated — a runaway SELECT shouldn't eat the context window. */
const MAX_OUTPUT_CHARS = 20_000;
const QUERY_TIMEOUT_MS = 30_000;

const QUERY_SHAPE = {
  sql: z
    .string()
    .min(1)
    .describe(
      "The SQL to run. Multiple statements separated by `;` are allowed, and run in one session. DDL and DML are permitted — this is a disposable dev database, and applying a migration is a normal thing to do here."
    ),
  service: z
    .string()
    .optional()
    .describe(
      "Which database to run against, by compose service name (e.g. 'postgres-core'). Optional when the env has exactly one database. Call `list_env_databases` if you don't know the names."
    ),
  database: z
    .string()
    .optional()
    .describe("Database name to connect to, if different from the service's default database."),
};

const DESCRIPTIONS = {
  list_env_databases:
    "List the databases running in this env — compose service name, engine, and default database/user for each. Call this before `query_env_database` when you don't already know the service names, or to check whether the env has a database at all.",
  query_env_database:
    "Run SQL against one of this env's databases and return the result.\n\nUse this for anything involving the env's data or schema: inspecting tables, checking what a migration did, seeding a fixture, applying a schema change. **You do not need network access, a connection string, or a psql client** — this runs the query inside the database container itself.\n\nThe data here is disposable dev data in a throwaway environment, so writes are allowed. Still, prefer the project's own migration tooling for schema changes that belong in source control: a change made only through this tool exists in the running container and nowhere in the repo, so it is lost on the next rebuild and invisible to everyone else.",
};

/**
 * SQL access to an env's own databases, for chat agents.
 *
 * The problem this solves: the Agent SDK runs inside the api container, which
 * sits on the platform network. Every env's database sits on that env's
 * private compose network, under a service name (`postgres-core`, `db`) that
 * repeats across envs. So the agent has no DNS route to it, no published port,
 * and no psql binary — and correctly reports it cannot reach the database.
 *
 * The fix is deliberately NOT to join the api to each env network: the names
 * collide, so `postgres-core` would resolve to whichever env Docker picked,
 * and a query meant for one environment would silently run against another.
 *
 * Instead the client runs where the server already is — `docker exec` into the
 * database container, which ships with its own psql/mysql. That makes the env
 * id, not DNS, the thing that selects the target, so cross-env confusion is
 * structurally impossible. It also needs no image changes and no open ports.
 *
 * Credentials come from `Env.detectedDatabases`, parsed out of the compose
 * file at start time — the same source the DB viewer button uses.
 */
@Injectable()
export class DbQueryService {
  constructor(
    @InjectPinoLogger(DbQueryService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService
  ) {}

  private async loadDatabases(
    envId: string
  ): Promise<{ ok: true; dbs: DetectedDatabase[] } | { ok: false; error: string }> {
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { containerStatus: true, detectedDatabases: true },
    });
    if (!env) return { ok: false, error: `Env ${envId} not found.` };
    const dbs = Array.isArray(env.detectedDatabases) ? (env.detectedDatabases as unknown as DetectedDatabase[]) : [];
    if (dbs.length === 0) {
      return {
        ok: false,
        error:
          "No databases were detected in this env's compose file. If the env defines one under a name the detector doesn't recognise, you can still reach it with `docker exec` via Bash.",
      };
    }
    if (env.containerStatus !== ContainerStatus.Running) {
      return {
        ok: false,
        error: `The env is '${env.containerStatus}', so its database container isn't up. Start the env first (start_env), then retry.`,
      };
    }
    return { ok: true, dbs };
  }

  /** Resolve a compose service to its running container id, scoped to THIS env's project. */
  private async containerFor(envId: string, service: string): Promise<string | null> {
    const project = composeProjectName(envId);
    try {
      const { stdout } = await exec(
        "docker",
        [
          "ps",
          "-q",
          "--filter",
          `label=com.docker.compose.project=${project}`,
          "--filter",
          `label=com.docker.compose.service=${service}`,
        ],
        { timeout: 10_000 }
      );
      return (
        stdout
          .split("\n")
          .map((s) => s.trim())
          .find(Boolean) ?? null
      );
    } catch {
      return null;
    }
  }

  private pick(
    dbs: DetectedDatabase[],
    service?: string
  ): { ok: true; db: DetectedDatabase } | { ok: false; error: string } {
    if (service) {
      const found = dbs.find((d) => d.service === service);
      if (!found) {
        return {
          ok: false,
          error: `No database service named '${service}' in this env. Available: ${dbs.map((d) => d.service).join(", ")}.`,
        };
      }
      return { ok: true, db: found };
    }
    if (dbs.length > 1) {
      // Guessing here would be worse than asking: picking the wrong one of two
      // databases writes real rows into the wrong schema, silently.
      return {
        ok: false,
        error: `This env has ${dbs.length} databases — pass \`service\` to say which one: ${dbs
          .map((d) => d.service)
          .join(", ")}.`,
      };
    }
    return { ok: true, db: dbs[0] };
  }

  /**
   * Build the argv for a one-shot client run inside the database container.
   * The password travels as an env var, never argv: `docker exec` argv is
   * visible in `ps` output to anything else sharing the host's pid namespace.
   */
  private clientArgv(containerId: string, db: DetectedDatabase, sql: string, database: string): string[] {
    const base = ["exec", "-i"];
    if (db.engine === "mysql") {
      base.push("-e", `MYSQL_PWD=${db.password}`, containerId);
      return [...base, "mysql", "-u", db.user, "-h", "127.0.0.1", "--table", database, "-e", sql];
    }
    base.push("-e", `PGPASSWORD=${db.password}`, containerId);
    return [
      ...base,
      "psql",
      "-U",
      db.user,
      "-d",
      database,
      "-h",
      "127.0.0.1",
      // Keep going past a failed statement rather than rolling the whole
      // script back, and report which statement failed.
      "-v",
      "ON_ERROR_STOP=0",
      "-c",
      sql,
    ];
  }

  describeMcpServer(envId: string): McpServerSpec {
    const self = this;

    const listDatabases: McpToolDescriptor<Record<string, never>> = {
      name: "list_env_databases",
      description: DESCRIPTIONS.list_env_databases,
      inputShape: {} as Record<string, never>,
      async handler() {
        const loaded = await self.loadDatabases(envId);
        if (!loaded.ok) {
          return { content: [{ type: "text" as const, text: loaded.error }], isError: true };
        }
        const lines = loaded.dbs.map(
          (d) =>
            `- service: ${d.service} | engine: ${d.engine} | database: ${d.database} | user: ${d.user}` +
            (d.publishedPort ? ` | published on host port ${d.publishedPort}` : "")
        );
        return {
          content: [
            {
              type: "text" as const,
              text: `Databases in this env:\n${lines.join("\n")}\n\nRun SQL with \`query_env_database\`.`,
            },
          ],
        };
      },
    };

    const queryDatabase: McpToolDescriptor<typeof QUERY_SHAPE> = {
      name: "query_env_database",
      description: DESCRIPTIONS.query_env_database,
      inputShape: QUERY_SHAPE,
      async handler(raw) {
        const args = z.object(QUERY_SHAPE).parse(raw);
        const loaded = await self.loadDatabases(envId);
        if (!loaded.ok) {
          return { content: [{ type: "text" as const, text: loaded.error }], isError: true };
        }
        const picked = self.pick(loaded.dbs, args.service);
        if (!picked.ok) {
          return { content: [{ type: "text" as const, text: picked.error }], isError: true };
        }
        const db = picked.db;
        const containerId = await self.containerFor(envId, db.service);
        if (!containerId) {
          return {
            content: [
              {
                type: "text" as const,
                text: `The '${db.service}' container isn't running right now. Check get_env_status, start the env if needed, then retry.`,
              },
            ],
            isError: true,
          };
        }
        const database = args.database || db.database;
        self.logger.info(`[db-query] env=${envId} service=${db.service} db=${database} sql=${args.sql.slice(0, 120)}`);
        try {
          const { stdout, stderr } = await exec("docker", self.clientArgv(containerId, db, args.sql, database), {
            timeout: QUERY_TIMEOUT_MS,
            maxBuffer: 10 * 1024 * 1024,
          });
          let text = [stdout, stderr]
            .filter((s) => s && s.trim())
            .join("\n")
            .trim();
          if (!text) text = "(statement completed; no rows returned)";
          if (text.length > MAX_OUTPUT_CHARS) {
            text = `${text.slice(0, MAX_OUTPUT_CHARS)}\n\n…truncated at ${MAX_OUTPUT_CHARS} characters. Narrow the query (add LIMIT, select fewer columns) to see the rest.`;
          }
          return { content: [{ type: "text" as const, text }] };
        } catch (err: unknown) {
          // A non-zero exit is the normal way a client reports a SQL error, and
          // its stderr is the actual message. Surfacing the spawn error alone
          // would hide the one line that says what was wrong with the query.
          const e = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean };
          if (e.killed) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Query timed out after ${QUERY_TIMEOUT_MS / 1000}s and was cancelled.`,
                },
              ],
              isError: true,
            };
          }
          const detail = [e.stdout, e.stderr]
            .filter((s) => s && s.trim())
            .join("\n")
            .trim();
          return {
            content: [{ type: "text" as const, text: detail || e.message || "Query failed." }],
            isError: true,
          };
        }
      },
    };

    return {
      name: "withvibe-db",
      version: "1.0.0",
      tools: [listDatabases, queryDatabase],
    };
  }

  createMcpServer(envId: string): McpSdkServerConfigWithInstance {
    const spec = this.describeMcpServer(envId);
    return createSdkMcpServer({
      name: spec.name,
      version: spec.version,
      tools: spec.tools.map((t) => tool(t.name, t.description, t.inputShape, t.handler)),
    });
  }
}
