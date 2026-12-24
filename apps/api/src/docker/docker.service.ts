import { Injectable } from "@nestjs/common";
import { ContainerStatus } from "../compute/container-status";
import { execFile, spawn, type ChildProcess } from "child_process";
import { promisify } from "util";
import { PrismaService } from "../prisma/prisma.service";
import { detectDatabasesFromFile } from "./database-detection";
import { composeProjectName } from "./compose-naming";
import { assertComposeFileSafe, ComposeSecurityError } from "./compose-security";
import { ComposeDiscoveryService, type ComposeContext } from "./compose-discovery.service";
import { EdgeNetworkingService } from "./edge-networking.service";
import { DbViewerService } from "./db-viewer.service";
import { PluginsService } from "../plugins/plugins.service";
import { BrowserSidecarService } from "./browser-sidecar.service";
import { PlaywrightMcpService } from "./playwright-mcp.service";
import { CodeServerService } from "./code-server.service";
import { CodeTunnelService } from "./code-tunnel.service";
import { EnvLogBufferService } from "../compute/env-log-buffer.service";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";

const exec = promisify(execFile);

// ---------- constants ------------------------------------------------------

const NON_HTTP_PORTS = new Set<number>([
  22, 25, 465, 587, 53, 1433, 1521, 1883, 8883, 2181, 3306, 5432, 5672, 6379, 9042, 9092, 9093, 11211, 27017, 27018,
  27019,
]);

const PREFERRED_WEB_PORTS = [
  3000, 3001, 3002, 3003, 5173, 5174, 4200, 8080, 8081, 8082, 8000, 8001, 5000, 5001, 4000, 4001, 80, 443,
];

// ---------- types ----------------------------------------------------------

type PsRecord = {
  Service?: string;
  State?: string;
  /** Exit status of a container that is no longer running. 0 = completed. */
  ExitCode?: number;
  Publishers?: Array<{ PublishedPort?: number; TargetPort?: number }>;
};
type PortCandidate = { published: number; target: number | null };

/**
 * A container that ran to completion rather than one that died.
 *
 * `exited` with code 0 is success; any non-zero code, or a state like
 * `restarting` / `dead` / `created`, is not. Deliberately narrow: this must
 * never excuse a real service that crashed.
 */
function isCompletedOneShot(r: PsRecord): boolean {
  return r.State === "exited" && r.ExitCode === 0;
}
export type { ComposeContext } from "./compose-discovery.service";

// ---------- service --------------------------------------------------------

/**
 * Docker-compose lifecycle for envs: start / stop / rebuild, and
 * `spawnLogProcess` for tailing container stdout once services are up.
 * This is the `local` compute target's engine — reached through
 * LocalDockerDriver via the EnvComputeService seam.
 *
 * Lifecycle output is pushed into the target-agnostic EnvLogBufferService
 * so the UI/MCP read one stream regardless of compute target.
 */
@Injectable()
export class DockerService {
  constructor(
    @InjectPinoLogger(DockerService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly composeDiscovery: ComposeDiscoveryService,
    private readonly edgeNetworking: EdgeNetworkingService,
    private readonly dbViewer: DbViewerService,
    private readonly qaBrowser: BrowserSidecarService,
    private readonly playwrightMcp: PlaywrightMcpService,
    private readonly codeServer: CodeServerService,
    private readonly codeTunnel: CodeTunnelService,
    private readonly plugins: PluginsService,
    private readonly logBuffer: EnvLogBufferService
  ) {}

  private pushLog(envId: string, chunk: string) {
    this.logBuffer.push(envId, chunk);
  }

  composeProjectName(envId: string): string {
    return composeProjectName(envId);
  }

  /** Compose-source resolution is target-agnostic (the FargateDriver resolves
   * the same compose file and translates it to a task definition), so it lives
   * in ComposeDiscoveryService; this facade keeps the single entry point. */
  getEnvironmentCompose(envId: string): Promise<ComposeContext | { error: string }> {
    return this.composeDiscovery.getEnvironmentCompose(envId);
  }

  // ---------- lifecycle ----------------------------------------------------

  async startEnvironment(envId: string): Promise<void> {
    await this.setStatus(envId, ContainerStatus.Starting, { error: null });
    void this.startBg(envId);
  }

  /**
   * `purgeVolumes` is for env DELETION only. A plain stop must leave named
   * volumes alone — that's the env's database, its maven cache, its
   * node_modules; the user expects them back on the next start. Deletion is
   * the only moment where dropping them is correct, and without it they
   * survive forever: nothing else in the system ever removes them.
   */
  async stopEnvironment(envId: string, options: { purgeVolumes?: boolean } = {}): Promise<void> {
    await this.setStatus(envId, ContainerStatus.Stopping, { error: null });
    void this.stopBg(envId, options);
  }

  async rebuildEnvironment(envId: string): Promise<void> {
    await this.setStatus(envId, ContainerStatus.Building, { error: null });
    void this.rebuildBg(envId);
  }

  /**
   * Per-service lifecycle action. Unlike the env-level methods above, this
   * does NOT touch the env-level `containerStatus` — per-service state is
   * derived from `docker ps` via listEnvContainers. Progress lines land in
   * the same log buffer the SSE endpoint streams.
   *
   * `--no-deps` keeps each action scoped to the named service: rebuilding
   * backend doesn't disturb postgres/redis. `--force-recreate` on rebuild
   * makes sure a new image actually replaces the running container.
   */
  async serviceAction(envId: string, service: string, action: "start" | "stop" | "restart" | "rebuild"): Promise<void> {
    void this.serviceBg(envId, service, action);
  }

  private async serviceBg(
    envId: string,
    service: string,
    action: "start" | "stop" | "restart" | "rebuild"
  ): Promise<void> {
    this.pushLog(envId, `[${action} ${service}] resolving compose…\n`);
    const ctx = await this.getEnvironmentCompose(envId);
    if ("error" in ctx) {
      this.pushLog(envId, `[${action} ${service}] ${ctx.error}\n`);
      return;
    }
    // Run the compose-security gate for ops that re-parse the compose file
    // (start/rebuild can introduce new containers). stop/restart only act on
    // already-running containers, so they don't need it.
    if (action === "start" || action === "rebuild") {
      const tag: "start" | "rebuild" = action === "rebuild" ? "rebuild" : "start";
      if (!(await this.assertComposeSafe(envId, ctx, tag))) return;
    }
    const proj = this.composeProjectName(envId);
    const argMap: Record<typeof action, string[]> = {
      start: ["up", "-d", "--no-deps", service],
      stop: ["stop", service],
      restart: ["restart", service],
      rebuild: ["up", "-d", "--build", "--no-deps", "--force-recreate", service],
    };
    try {
      await this.runCompose(envId, proj, ctx.composeFile, argMap[action], 10 * 60 * 1000);
      this.pushLog(envId, `[${action} ${service}] done\n`);
    } catch (err) {
      this.pushLog(envId, `[${action} ${service}] FAILED: ${this.formatErr(err)}\n`);
    }
  }

  /**
   * Authoritative compose-security gate. Resolves the compose exactly as
   * `docker compose up` will (interpolation/anchors/extends/include) and
   * rejects host-escape directives — privileged, host namespaces, device
   * passthrough, the Docker socket, and bind mounts that resolve outside
   * the env's own directory. Returns true if safe; on rejection it records
   * the env error + log line and returns false.
   *
   * This sits at the single run chokepoint, so it covers EVERY compose
   * source: custom, uploaded asset, env-root (which the autonomous agent
   * writes itself), repo-derived, and post-rewrite template.
   */
  private async assertComposeSafe(envId: string, ctx: ComposeContext, tag: "start" | "rebuild"): Promise<boolean> {
    try {
      await assertComposeFileSafe(
        ctx.composeFile,
        ctx.envDir,
        this.composeProjectName(envId),
        // The rewriter attaches this env's exposed services to its OWN
        // per-env external proxy network (`<project>-edge`, Phase 2 isolation
        // — see TemplateMaterializerService.perEnvProxyNetwork). Allow exactly
        // that, plus the legacy shared PROXY_NETWORK so envs materialized
        // before Phase 2 still pass on restart until re-materialized. Any
        // other external network is still rejected.
        {
          allowedExternalNetworks: [process.env.PROXY_NETWORK || "proxy", `${this.composeProjectName(envId)}-edge`],
        }
      );
      return true;
    } catch (err) {
      if (err instanceof ComposeSecurityError) {
        this.pushLog(envId, `[${tag}] ${err.message}\n`);
        await this.setStatus(envId, ContainerStatus.Error, { error: err.message });
        return false;
      }
      throw err;
    }
  }

  private async startBg(envId: string): Promise<void> {
    this.logBuffer.clear(envId);
    this.pushLog(envId, `[start] resolving compose file…\n`);
    const ctx = await this.getEnvironmentCompose(envId);
    if ("error" in ctx) {
      this.pushLog(envId, `[start] ${ctx.error}\n`);
      await this.setStatus(envId, ContainerStatus.Error, { error: ctx.error });
      return;
    }
    this.pushLog(envId, `[start] using compose: ${ctx.composeFile} (${ctx.source})\n`);
    if (!(await this.assertComposeSafe(envId, ctx, "start"))) return;
    await this.refreshDetectedDatabases(envId, ctx.composeFile);
    const proj = this.composeProjectName(envId);
    try {
      await this.setStatus(envId, ContainerStatus.Building);
      await this.edgeNetworking.ensureEnvProxyNet(envId, ctx.composeFile);
      await this.runCompose(envId, proj, ctx.composeFile, ["up", "-d", "--build", "--remove-orphans"], 15 * 60 * 1000);
      await this.finalizeAfterUp(envId, proj, ctx.composeFile);
    } catch (err) {
      const msg = this.formatErr(err);
      await this.setStatus(envId, ContainerStatus.Error, { error: msg });
    }
  }

  private async stopBg(envId: string, options: { purgeVolumes?: boolean } = {}): Promise<void> {
    const purge = options.purgeVolumes === true;
    this.pushLog(envId, purge ? `[stop] shutting down + removing volumes…\n` : `[stop] shutting down…\n`);
    // Tear down the DB viewer + QA browser sidecars first — their network
    // goes away with `compose down --remove-orphans`, so stopping them after
    // would fail.
    await this.dbViewer.stopQuiet(envId);
    await this.playwrightMcp.closeForEnv(envId);
    await this.qaBrowser.stopQuiet(envId);
    await this.codeServer.stopQuiet(envId);
    // Installed plugin containers join the same env network — same
    // teardown-before-compose-down constraint.
    await this.plugins.stopAllForEnv(envId).catch(() => {});
    // Per-user tunnel sidecars are long-lived (one per user, shared across
    // envs), so we don't kill them — just disconnect them from this env's
    // compose network so it can be removed cleanly. Their other envs (and
    // the user's IDE state) stay up.
    await this.codeTunnel.stopAllForEnv(envId).catch(() => {});
    // Detach Traefik so the edge net has no endpoints left and can be removed
    // after compose down. Other envs have their own edge nets — unaffected.
    await this.edgeNetworking.disconnectTraefik(envId);
    const proj = this.composeProjectName(envId);
    try {
      // --remove-orphans: kills renamed containers still labeled for this
      // project. -t 10: give services 10s to shut down cleanly.
      await this.runComposeBare(
        envId,
        proj,
        ["down", "--remove-orphans", "-t", "10", ...(purge ? ["-v"] : [])],
        2 * 60 * 1000
      );

      const stragglers = await this.listProjectContainers(proj);
      if (stragglers.length > 0) {
        this.pushLog(
          envId,
          `[stop] ${stragglers.length} container(s) still alive after compose down — force-removing: ${stragglers.join(", ")}\n`
        );
        for (const id of stragglers) {
          try {
            await exec("docker", ["rm", "-f", id], { timeout: 30_000 });
            this.pushLog(envId, `[stop] force-removed ${id}\n`);
          } catch (err) {
            this.pushLog(envId, `[stop] failed to remove ${id}: ${this.formatErr(err)}\n`);
          }
        }
      }

      if (purge) await this.removeProjectVolumes(envId, proj);

      await this.edgeNetworking.removeEnvProxyNet(envId);
      await this.setStatus(envId, ContainerStatus.Stopped, { ports: {} });
      this.pushLog(envId, `[stop] done\n`);
    } catch (err) {
      const msg = this.formatErr(err);
      await this.setStatus(envId, ContainerStatus.Error, { error: msg });
    }
  }

  private async rebuildBg(envId: string): Promise<void> {
    this.logBuffer.clear(envId);
    this.pushLog(envId, `[rebuild] resolving compose file…\n`);
    const ctx = await this.getEnvironmentCompose(envId);
    if ("error" in ctx) {
      this.pushLog(envId, `[rebuild] ${ctx.error}\n`);
      await this.setStatus(envId, ContainerStatus.Error, { error: ctx.error });
      return;
    }
    this.pushLog(envId, `[rebuild] using compose: ${ctx.composeFile} (${ctx.source})\n`);
    // Gate BEFORE any teardown so a rejected compose never disrupts a
    // currently-running env.
    if (!(await this.assertComposeSafe(envId, ctx, "rebuild"))) return;
    await this.refreshDetectedDatabases(envId, ctx.composeFile);
    // Rebuild does compose down first — sidecar networks are about to vanish.
    await this.dbViewer.stopQuiet(envId);
    await this.playwrightMcp.closeForEnv(envId);
    await this.qaBrowser.stopQuiet(envId);
    await this.codeServer.stopQuiet(envId);
    await this.plugins.stopAllForEnv(envId).catch(() => {});
    await this.codeTunnel.stopAllForEnv(envId).catch(() => {});
    const proj = this.composeProjectName(envId);
    try {
      await this.runCompose(
        envId,
        proj,
        ctx.composeFile,
        ["down", "--remove-orphans", "-t", "10"],
        2 * 60 * 1000
      ).catch(() => {});
      await this.edgeNetworking.ensureEnvProxyNet(envId, ctx.composeFile);
      await this.runCompose(envId, proj, ctx.composeFile, ["up", "-d", "--build", "--remove-orphans"], 15 * 60 * 1000);
      await this.finalizeAfterUp(envId, proj, ctx.composeFile);
    } catch (err) {
      const msg = this.formatErr(err);
      await this.setStatus(envId, ContainerStatus.Error, { error: msg });
    }
  }

  private async finalizeAfterUp(envId: string, proj: string, composeFile: string): Promise<void> {
    const records = await this.composeRecords(proj);
    if (records.length === 0) {
      const logs = await this.composeLogs(proj);
      await this.setStatus(envId, ContainerStatus.Error, {
        error: `No containers exist after start.\n\n${this.tail(logs, 3000)}`,
      });
      return;
    }

    // A container that exited 0 did its job — it is not a broken env.
    //
    // One-shot containers are a first-class compose pattern: an init step that
    // seeds a volume, runs a migration or warms a cache, and that other
    // services wait for via `depends_on: { condition:
    // service_completed_successfully }`. Compose itself will not start the
    // dependents until such a container exits 0, so by the time we get here a
    // zero exit is proof the step succeeded.
    //
    // Treating "not running" as failure called those envs broken while every
    // real service was up and healthy — and the logs said so, which made the
    // error read as nonsense.
    const failed = records.filter((r) => r.State !== "running" && !isCompletedOneShot(r));
    if (failed.length > 0) {
      const failedNames = failed
        .map((r) => {
          const code = typeof r.ExitCode === "number" ? `, exit ${r.ExitCode}` : "";
          return `${r.Service ?? "?"} (${r.State ?? "?"}${code})`;
        })
        .join(", ");
      const logs = await this.composeLogs(proj);
      await this.setStatus(envId, ContainerStatus.Error, {
        error: `Container(s) not running: ${failedNames}\n\n${this.tail(logs, 3000)}`,
      });
      return;
    }

    // Everything that was supposed to stay up is up. If the ONLY containers in
    // the project are completed one-shots, there is no env to speak of.
    if (records.every(isCompletedOneShot)) {
      const logs = await this.composeLogs(proj);
      await this.setStatus(envId, ContainerStatus.Error, {
        error: `Every container exited — this compose has no long-running service.\n\n${this.tail(logs, 3000)}`,
      });
      return;
    }

    // Containers are up — bridge Traefik onto this env's edge net so its
    // public hostname(s) start routing. Idempotent across rebuilds.
    await this.edgeNetworking.connectTraefik(envId);
    // Connect any opt-in services to operator-authorized shared infra.
    await this.edgeNetworking.attachSharedInfra(envId, proj, composeFile);

    const ports = this.extractPorts(records);
    await this.setStatus(envId, ContainerStatus.Running, { ports });
  }

  // ---------- compose helpers ----------------------------------------------

  private async composeRecords(proj: string): Promise<PsRecord[]> {
    try {
      const { stdout } = await exec("docker", ["compose", "-p", proj, "ps", "-a", "--format", "json"], {
        timeout: 15_000,
      });
      const lines = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const records: PsRecord[] = [];
      if (lines.length === 1 && lines[0].startsWith("[")) {
        try {
          records.push(...(JSON.parse(lines[0]) as PsRecord[]));
        } catch {}
      } else {
        for (const l of lines) {
          try {
            records.push(JSON.parse(l) as PsRecord);
          } catch {}
        }
      }
      return records;
    } catch {
      return [];
    }
  }

  private async composeLogs(proj: string, tail = 200): Promise<string> {
    try {
      const { stdout, stderr } = await exec(
        "docker",
        ["compose", "-p", proj, "logs", "--no-color", "--tail", String(tail)],
        { timeout: 10_000, maxBuffer: 5 * 1024 * 1024 }
      );
      return stdout + (stderr ? `\n${stderr}` : "");
    } catch (err) {
      const e = err as Error & { stdout?: string; stderr?: string };
      return `${e.stdout || ""}\n${e.stderr || e.message || ""}`;
    }
  }

  private async listProjectContainers(proj: string): Promise<string[]> {
    try {
      const { stdout } = await exec(
        "docker",
        ["ps", "-a", "--filter", `label=com.docker.compose.project=${proj}`, "--format", "{{.ID}}"],
        { timeout: 15_000 }
      );
      return stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /**
   * Drop every volume compose labeled for this project. Runs after
   * `down -v` rather than instead of it: `down -v` only knows the volumes
   * declared in the compose file it resolved, and by delete time that file
   * is often unreachable (template edited or removed, clone already torn
   * down), so on its own it silently leaves the whole set behind.
   *
   * Deletion-only — the caller gates this behind `purgeVolumes`.
   */
  private async removeProjectVolumes(envId: string, proj: string): Promise<void> {
    let names: string[];
    try {
      const { stdout } = await exec(
        "docker",
        ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${proj}`],
        { timeout: 15_000 }
      );
      names = stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    } catch (err) {
      this.pushLog(envId, `[stop] could not list volumes for ${proj}: ${this.formatErr(err)}\n`);
      return;
    }
    if (names.length === 0) return;
    this.pushLog(envId, `[stop] removing ${names.length} volume(s): ${names.join(", ")}\n`);
    try {
      await exec("docker", ["volume", "rm", "-f", ...names], {
        timeout: 60_000,
      });
    } catch (err) {
      // A volume still attached to a container outside this project can't be
      // removed; log it rather than failing the whole teardown.
      this.pushLog(envId, `[stop] volume removal failed: ${this.formatErr(err)}\n`);
    }
  }

  private extractPorts(records: PsRecord[]): Record<string, number> {
    const ports: Record<string, number> = {};
    const candidates: PortCandidate[] = [];
    type Entry = { service: string | null; target: number | null; published: number };
    const seen = new Set<string>();
    const entries: Entry[] = [];
    for (const rec of records) {
      if (rec.State !== "running") continue;
      const service = rec.Service?.trim() || null;
      for (const p of rec.Publishers || []) {
        if (typeof p.PublishedPort !== "number" || p.PublishedPort <= 0) continue;
        const target = typeof p.TargetPort === "number" ? p.TargetPort : null;
        candidates.push({ published: p.PublishedPort, target });
        const dedupeKey = `${service ?? ""}|${target ?? ""}|${p.PublishedPort}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        entries.push({ service, target, published: p.PublishedPort });
      }
    }
    const targetsByService = new Map<string, Set<number | null>>();
    for (const e of entries) {
      if (!e.service) continue;
      const set = targetsByService.get(e.service) ?? new Set();
      set.add(e.target);
      targetsByService.set(e.service, set);
    }
    for (const e of entries) {
      const base = e.service ?? (e.target !== null ? `svc_${e.target}` : null);
      if (!base) continue;
      const multi = e.service ? (targetsByService.get(e.service)?.size ?? 0) > 1 : false;
      const key = multi && e.target !== null ? `${base}_${e.target}` : base;
      ports[key] = e.published;
    }
    const web = this.pickWebPort(candidates);
    if (web !== null) ports.web = web;
    return ports;
  }

  private pickWebPort(candidates: PortCandidate[]): number | null {
    const webCandidates = candidates.filter(
      (c) => !NON_HTTP_PORTS.has(c.published) && !NON_HTTP_PORTS.has(c.target ?? -1)
    );
    if (webCandidates.length === 0) return null;
    for (const p of PREFERRED_WEB_PORTS) {
      const hit = webCandidates.find((c) => c.target === p || c.published === p);
      if (hit) return hit.published;
    }
    return webCandidates[0].published;
  }

  // ---------- spawning ----------------------------------------------------

  /**
   * How much of compose's own output to carry into the rejection message.
   *
   * The full stream goes to the in-memory log buffer, which the UI renders —
   * but that buffer is cleared on the next start and dies with the API process,
   * while `Env.containerError` is what survives. Persisting only
   * "[docker compose exited with code 1]" means a failure that isn't
   * reproduced within the same process is permanently undiagnosable: the one
   * line that said *why* is gone.
   */
  private static readonly COMPOSE_ERROR_TAIL_CHARS = 2000;

  private spawnComposeStreaming(envId: string, dockerArgs: string[], timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn("docker", dockerArgs, {
        stdio: ["ignore", "pipe", "pipe"],
      });
      // Compose writes its progress to stderr, so the failing line is in here
      // along with a lot of noise. Keep a bounded tail of everything, and the
      // lines that actually look like errors separately — the real cause is
      // often scrolled off by the "Container X Stopping/Removing" cascade that
      // follows it.
      let tail = "";
      const errorLines: string[] = [];
      const forward = (buf: Buffer) => {
        const text = buf.toString("utf-8");
        this.pushLog(envId, text);
        tail = (tail + text).slice(-DockerService.COMPOSE_ERROR_TAIL_CHARS);
        for (const line of text.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          if (/\b(error|failed|fatal|denied|unauthorized|no such|not found|cannot|refused)\b/i.test(trimmed)) {
            errorLines.push(trimmed);
          }
        }
      };
      child.stdout?.on("data", forward);
      child.stderr?.on("data", forward);

      const timer = setTimeout(() => {
        this.pushLog(envId, `\n[timeout after ${timeoutMs / 1000}s — killing]\n`);
        try {
          child.kill("SIGTERM");
        } catch {}
      }, timeoutMs);

      child.on("error", (err) => {
        clearTimeout(timer);
        this.pushLog(envId, `\n[spawn error: ${err.message}]\n`);
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve();
        } else {
          const banner = `[docker compose exited with code ${code}]`;
          this.pushLog(envId, `\n${banner}\n`);
          // Prefer the matched error lines; fall back to the raw tail so an
          // unrecognized failure still leaves something to read.
          const detail = errorLines.length > 0 ? errorLines.slice(-6).join("\n") : tail.trim();
          reject(new Error(detail ? `${banner}\n${detail}` : banner));
        }
      });
    });
  }

  private runCompose(
    envId: string,
    proj: string,
    composeFile: string,
    args: string[],
    timeoutMs: number
  ): Promise<void> {
    return this.spawnComposeStreaming(envId, ["compose", "-p", proj, "-f", composeFile, ...args], timeoutMs);
  }

  private runComposeBare(envId: string, proj: string, args: string[], timeoutMs: number): Promise<void> {
    return this.spawnComposeStreaming(envId, ["compose", "-p", proj, ...args], timeoutMs);
  }

  async spawnLogProcess(envId: string): Promise<{ child: ChildProcess } | { error: string }> {
    const ctx = await this.getEnvironmentCompose(envId);
    const proj = this.composeProjectName(envId);
    const args = ["compose", "-p", proj];
    if (!("error" in ctx)) args.push("-f", ctx.composeFile);
    args.push("logs", "-f", "--tail", "200", "--no-color");
    try {
      const child = spawn("docker", args, {
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { child };
    } catch (err) {
      return { error: this.formatErr(err) };
    }
  }

  /** Classify a `docker ps` status string by its embedded healthcheck state.
   * "Up 2m (healthy)" → healthy; "Up 5s (health: starting)" → starting;
   * "(unhealthy)" → unhealthy; "Up 2m" (no healthcheck) → none. */
  private parseHealth(status: string): "healthy" | "starting" | "unhealthy" | "none" {
    if (/\(healthy\)/.test(status)) return "healthy";
    if (/\(health: starting\)/.test(status)) return "starting";
    if (/\(unhealthy\)/.test(status)) return "unhealthy";
    return "none";
  }

  async listEnvContainers(envId: string): Promise<{
    containers: {
      id: string;
      name: string;
      service: string;
      status: string;
      image: string;
      health: "healthy" | "starting" | "unhealthy" | "none";
    }[];
    /** True once every running container is past its healthcheck (or has none).
     * False while any container is still "health: starting" — i.e. the service
     * inside is booting even though the container is "up". Lets the UI show
     * "Service starting…" instead of a broken preview. Envs without any
     * healthcheck report true as soon as they're running (no regression). */
    serviceReady: boolean;
  }> {
    const project = this.composeProjectName(envId);
    try {
      // `service` comes from com.docker.compose.service so the per-service
      // lifecycle endpoint can take it as `docker compose <verb> <service>`
      // without re-parsing the container name. Falls back to the container
      // name when the label is missing (shouldn't happen for compose-owned
      // containers, but defensive).
      const { stdout } = await exec(
        "docker",
        [
          "ps",
          "--filter",
          `label=com.docker.compose.project=${project}`,
          "--format",
          '{{.ID}}\t{{.Names}}\t{{.Label "com.docker.compose.service"}}\t{{.Status}}\t{{.Image}}',
        ],
        { timeout: 10_000 }
      );
      const containers = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => {
          const [idPart, name, service, status, image] = line.split("\t");
          return {
            id: idPart,
            name,
            service: service || name,
            status,
            image,
            health: this.parseHealth(status),
          };
        });
      // Ready when at least one container is up and none is still mid-
      // healthcheck. "unhealthy" is an error state, not "starting", so it
      // doesn't hold readiness back forever — the preview surfaces the failure.
      const serviceReady = containers.length > 0 && !containers.some((c) => c.health === "starting");
      return { containers, serviceReady };
    } catch {
      return { containers: [], serviceReady: false };
    }
  }

  /**
   * Read runtime stdout/stderr of a single compose service in this env. Works
   * for both running and stopped/crashed containers (uses `docker ps -a`), so
   * it is the right tool for diagnosing app-level errors once the stack is up.
   * Different from getLogBufferSnapshot, which only holds the compose
   * lifecycle/build output streamed during start/rebuild.
   */
  async getServiceLogs(
    envId: string,
    service: string,
    tail: number
  ): Promise<
    | {
        ok: true;
        text: string;
        service: string;
        containerIds: string[];
      }
    | {
        ok: false;
        error: string;
        knownServices: string[];
      }
  > {
    const project = this.composeProjectName(envId);
    let containerIds: string[] = [];
    try {
      const { stdout } = await exec(
        "docker",
        [
          "ps",
          "-a",
          "--filter",
          `label=com.docker.compose.project=${project}`,
          "--filter",
          `label=com.docker.compose.service=${service}`,
          "--format",
          "{{.ID}}",
        ],
        { timeout: 10_000 }
      );
      containerIds = stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    } catch (err) {
      return {
        ok: false,
        error: `docker ps failed: ${(err as Error).message}`,
        knownServices: [],
      };
    }
    if (containerIds.length === 0) {
      const { containers } = await this.listEnvContainers(envId);
      const knownServices = Array.from(new Set(containers.map((c) => c.service))).sort();
      return {
        ok: false,
        error: `No container found for service "${service}" in env ${envId}.`,
        knownServices,
      };
    }
    const blocks: string[] = [];
    for (const id of containerIds) {
      try {
        const { stdout, stderr } = await exec("docker", ["logs", "--tail", String(tail), "--timestamps", id], {
          timeout: 15_000,
          maxBuffer: 8 * 1024 * 1024,
        });
        const combined = this.stripAnsi((stdout || "") + (stderr || ""));
        blocks.push(containerIds.length > 1 ? `--- container ${id} ---\n${combined}` : combined);
      } catch (err) {
        blocks.push(`--- container ${id}: failed to read logs (${(err as Error).message}) ---`);
      }
    }
    return {
      ok: true,
      text: blocks.join("\n").trimEnd(),
      service,
      containerIds,
    };
  }

  private async refreshDetectedDatabases(envId: string, composeFile: string): Promise<void> {
    const detected = await detectDatabasesFromFile(composeFile);
    await this.prisma.client.env.update({
      where: { id: envId },
      data: { detectedDatabases: JSON.parse(JSON.stringify(detected)) },
    });
    if (detected.length > 0) {
      const summary = detected.map((d) => `${d.service} (${d.engine})`).join(", ");
      this.pushLog(envId, `[start] detected databases: ${summary}\n`);
    }
  }

  // ---------- status + error helpers ---------------------------------------

  private async setStatus(
    envId: string,
    status: ContainerStatus,
    extra: {
      error?: string | null;
      ports?: Record<string, number>;
    } = {}
  ): Promise<void> {
    await this.prisma.client.env.update({
      where: { id: envId },
      data: {
        containerStatus: status,
        lastContainerAt: new Date(),
        ...(extra.error !== undefined && { containerError: extra.error }),
        ...(extra.ports !== undefined && {
          containerPorts: JSON.parse(JSON.stringify(extra.ports)),
        }),
      },
    });
  }

  private stripAnsi(s: string): string {
    // eslint-disable-next-line no-control-regex
    return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
  }

  private tail(s: string, max: number): string {
    const cleaned = this.stripAnsi(s).trim();
    return cleaned.length > max ? "…" + cleaned.slice(-max) : cleaned;
  }

  private formatErr(err: unknown): string {
    if (err instanceof Error) {
      const e = err as Error & {
        stderr?: string | Buffer;
        stdout?: string | Buffer;
      };
      const stderr = typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf-8") || "";
      const stdout = typeof e.stdout === "string" ? e.stdout : e.stdout?.toString("utf-8") || "";
      const combined = [stdout, stderr]
        .filter((s) => s.trim())
        .join("\n")
        .trim();
      if (combined) return this.tail(combined, 3000);
      return this.tail(err.message, 3000);
    }
    return this.tail(String(err), 3000);
  }
}
