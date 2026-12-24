import { Injectable } from "@nestjs/common";
import { execFile } from "child_process";
import { promisify } from "util";
import { readFile } from "fs/promises";
import { PrismaService } from "../prisma/prisma.service";
import { composeProjectName } from "./compose-naming";
import { readSharedServices } from "../templates/compose-rewriter";
import { EnvLogBufferService } from "../compute/env-log-buffer.service";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";

const exec = promisify(execFile);

/**
 * Platform-side Docker network wiring around each env's compose stack:
 * the per-env Traefik edge network (Phase 2 isolation) and the operator-
 * authorized shared-infra bridge (Phase 3). Pure `docker network` plumbing —
 * no compose lifecycle — invoked by DockerService at start/stop/finalize.
 */
@Injectable()
export class EdgeNetworkingService {
  constructor(
    @InjectPinoLogger(EdgeNetworkingService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly logBuffer: EnvLogBufferService
  ) {}

  private pushLog(envId: string, chunk: string) {
    this.logBuffer.push(envId, chunk);
  }

  // ---------- per-env Traefik network (Phase 2 multi-tenant isolation) ------
  //
  // Each subdomain-routed env gets its OWN external Docker network
  // (`<project>-edge`) instead of every env sharing one flat proxy network.
  // Envs therefore never share an L2/L3 segment, so one env's bare service
  // name can't resolve to another env's container. Traefik is the only thing
  // bridged across envs — the platform connects it to each env's edge net so
  // it can still route public traffic. The network is platform-managed
  // (declared `external: true` in the rewritten compose) so it carries no
  // `com.docker.compose.project` label and the sidecar/runner network
  // resolution (db-viewer.findEnvNetwork etc.) is completely unaffected.

  /** Cached resolved Traefik container name (see resolveTraefikContainer). */
  private resolvedTraefik: string | null = null;

  /** The Traefik container to bridge onto env edge nets. Honors
   * WITHVIBE_TRAEFIK_CONTAINER; otherwise discovers the running Traefik by its
   * Compose service label, so the `-1` replica suffix and the stack's project
   * name are never assumed. (The old hardcoded "withvibe-traefik" missed the
   * `-1` suffix, so `network connect` failed silently and envs 504'd.) Falls
   * back to the conventional name; only a successful discovery is cached. */
  private async resolveTraefikContainer(): Promise<string> {
    const override = process.env.WITHVIBE_TRAEFIK_CONTAINER;
    if (override) return override;
    if (this.resolvedTraefik) return this.resolvedTraefik;
    try {
      const { stdout } = await exec(
        "docker",
        ["ps", "--filter", "label=com.docker.compose.service=traefik", "--format", "{{.Names}}"],
        { timeout: 10_000 }
      );
      const name = stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)[0];
      if (name) {
        this.resolvedTraefik = name;
        return name;
      }
    } catch {
      // daemon not ready / no match — fall back and retry on the next call
    }
    return "withvibe-traefik-1";
  }

  /** This env's per-env proxy network name, or null when the env is not
   * subdomain-routed (port-mode envs have no Traefik and publish host
   * ports instead, so there is nothing to isolate or connect). */
  private async perEnvProxyNet(envId: string): Promise<string | null> {
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { routingMode: true },
    });
    return env?.routingMode === "subdomain" ? `${composeProjectName(envId)}-edge` : null;
  }

  /** Create the env's edge network BEFORE `compose up` (the rewritten compose
   * declares it `external: true`, so it must already exist). Gated on the
   * materialized compose actually referencing it, so envs materialized before
   * Phase 2 (still on the shared net) don't accumulate an orphan network.
   * Idempotent + best-effort: "already exists" and a missing daemon are fine. */
  async ensureEnvProxyNet(envId: string, composeFile: string): Promise<void> {
    const net = await this.perEnvProxyNet(envId);
    if (!net) return;
    let compose = "";
    try {
      compose = await readFile(composeFile, "utf8");
    } catch {
      return;
    }
    if (!compose.includes(net)) return; // legacy compose still on shared net
    await exec("docker", ["network", "create", "--label", `com.withvibe.env=${envId}`, net], { timeout: 15_000 }).catch(
      () => undefined
    );
    this.pushLog(envId, `[net] per-env proxy network ${net} ready\n`);
  }

  /** Connect Traefik to this env's edge net so it can route to the env's
   * exposed services. No-op for legacy envs (no edge net) and idempotent when
   * Traefik is already attached. A *real* failure is logged loudly — it means
   * the env's public hostname will 504 until fixed, which must never again be
   * a silent swallow. */
  async connectTraefik(envId: string): Promise<void> {
    const net = await this.perEnvProxyNet(envId);
    if (!net) return;
    // Legacy (pre-isolation) envs reference the shared net, not `-edge`, so the
    // edge net is never created — there is nothing to bridge.
    const edgeExists = await exec("docker", ["network", "inspect", net], {
      timeout: 10_000,
    })
      .then(() => true)
      .catch(() => false);
    if (!edgeExists) return;
    const traefik = await this.resolveTraefikContainer();
    try {
      await exec("docker", ["network", "connect", net, traefik], {
        timeout: 10_000,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Idempotent happy path: Traefik is already on the net.
      if (/already exists|endpoint with name/i.test(msg)) return;
      this.logger.warn(
        { envId, net, traefik, err: msg },
        `Failed to attach Traefik (${traefik}) to env edge net ${net}; ` +
          `public routing will 504 until fixed — check WITHVIBE_TRAEFIK_CONTAINER`
      );
      this.pushLog(envId, `[net] WARN: could not attach Traefik to ${net}: ${msg}\n`);
    }
  }

  /**
   * Re-attach Traefik to the edge net of every running env.
   *
   * Traefik is connected to an env's edge net when the env *starts*. A Traefik
   * container that is restarted or recreated afterwards comes back attached to
   * nothing, and every running env's public hostname dies — while the env's
   * own containers stay up and healthy, so nothing anywhere reports a problem.
   * The only symptom is that the preview URL stops answering.
   *
   * Nothing re-established those attachments, and an API restart could not
   * help: Traefik restarts independently of the API. Hence a periodic sweep
   * rather than a boot hook.
   *
   * `connectTraefik` is idempotent, so the common case (everything already
   * attached) costs one `docker network inspect` per running env and changes
   * nothing. Returns how many attachments it had to repair.
   */
  async reconcileTraefikAttachments(): Promise<number> {
    const running = await this.prisma.client.env.findMany({
      where: { containerStatus: "running", routingMode: "subdomain" },
      select: { id: true },
    });
    if (running.length === 0) return 0;

    const traefik = await this.resolveTraefikContainer();
    let repaired = 0;

    for (const env of running) {
      const net = await this.perEnvProxyNet(env.id);
      if (!net) continue;

      const attached = await exec(
        "docker",
        ["network", "inspect", net, "--format", "{{range .Containers}}{{.Name}} {{end}}"],
        {
          timeout: 10_000,
        }
      )
        .then(({ stdout }) => stdout.includes(traefik))
        .catch(() => true); // network missing or unreadable — not ours to repair

      if (attached) continue;

      this.logger.warn(
        { envId: env.id, net, traefik },
        "Traefik is not attached to a running env's edge net — public routing is down for it; re-attaching"
      );
      await this.connectTraefik(env.id);
      repaired += 1;
    }

    if (repaired > 0) {
      this.logger.warn({ repaired }, `Re-attached Traefik to ${repaired} env edge net(s)`);
    }
    return repaired;
  }

  /** Detach Traefik from the edge net so the network can then be removed. */
  async disconnectTraefik(envId: string): Promise<void> {
    const net = await this.perEnvProxyNet(envId);
    if (!net) return;
    const traefik = await this.resolveTraefikContainer();
    await exec("docker", ["network", "disconnect", net, traefik], {
      timeout: 10_000,
    }).catch(() => undefined);
  }

  /** Remove the env's edge net on stop. No-op for legacy envs (net was never
   * created) and silently skipped if still busy — a stray empty network is
   * harmless and gets swept on the next stop. */
  async removeEnvProxyNet(envId: string): Promise<void> {
    const net = await this.perEnvProxyNet(envId);
    if (!net) return;
    await exec("docker", ["network", "rm", net], { timeout: 10_000 }).catch(() => undefined);
  }

  // ---------- cross-env shared infra (Phase 3) -----------------------------
  //
  // Phase 3 deliberately punches a CONTROLLED hole through the Phase 1–2
  // isolation so a company can run ONE shared DB across chosen envs. Trust
  // model: an env's compose may carry `x-use-shared` on a service, but that
  // is INTENT ONLY — it grants nothing. The operator authorizes which envs
  // may use shared infra (allowlist by env id, or template id/slug); only
  // then does the platform `docker network connect` the opted-in service to
  // the operator-owned shared network. Fail-closed: disabled unless
  // WITHVIBE_SHARED_NET is set, and unauthorized envs are skipped + logged.
  // The shared resource is reached by its stable name on that network — the
  // env never gets a bare `mysql`/`db` that could collide cross-env.

  private sharedNet(): string {
    return (process.env.WITHVIBE_SHARED_NET || "").trim();
  }

  private sharedAllowlist(name: string): Set<string> {
    return new Set(
      (process.env[name] || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    );
  }

  /** Operator-granted authorization for shared infra. Fail-closed: false
   * unless WITHVIBE_SHARED_NET is set AND the env (by id) or its template
   * (by id or slug) is on the operator allowlist. */
  private async isSharedAuthorized(envId: string): Promise<boolean> {
    if (!this.sharedNet()) return false;
    if (this.sharedAllowlist("WITHVIBE_SHARED_ENVS").has(envId)) return true;
    const tpls = this.sharedAllowlist("WITHVIBE_SHARED_TEMPLATES");
    if (tpls.size === 0) return false;
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { templateId: true, template: { select: { slug: true } } },
    });
    if (!env) return false;
    return (
      (env.templateId != null && tpls.has(env.templateId)) ||
      (env.template?.slug != null && tpls.has(env.template.slug))
    );
  }

  /** Connect services that opted into shared infra to the operator's shared
   * network — only when the operator authorized this env. Best-effort. */
  async attachSharedInfra(envId: string, proj: string, composeFile: string): Promise<void> {
    let optedIn: string[] = [];
    try {
      optedIn = readSharedServices(await readFile(composeFile, "utf8"));
    } catch {
      return;
    }
    if (optedIn.length === 0) return;

    const net = this.sharedNet();
    if (!net) {
      this.pushLog(
        envId,
        `[shared] ${optedIn.join(", ")} requested shared infra but ` +
          `WITHVIBE_SHARED_NET is not configured here — ignored\n`
      );
      return;
    }
    if (!(await this.isSharedAuthorized(envId))) {
      this.pushLog(
        envId,
        `[shared] env not authorized for shared infra — NOT attaching ` +
          `${optedIn.join(", ")} to "${net}" (operator must allowlist this ` +
          `env id or its template via WITHVIBE_SHARED_ENVS / ` +
          `WITHVIBE_SHARED_TEMPLATES)\n`
      );
      return;
    }

    for (const svc of optedIn) {
      let ids: string[] = [];
      try {
        const { stdout } = await exec("docker", ["compose", "-p", proj, "ps", "-q", svc], { timeout: 10_000 });
        ids = stdout
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean);
      } catch {
        ids = [];
      }
      for (const id of ids) {
        await exec("docker", ["network", "connect", net, id], {
          timeout: 10_000,
        }).catch(() => undefined); // already-connected / missing net → no-op
      }
      if (ids.length > 0) this.pushLog(envId, `[shared] attached ${svc} to shared network "${net}"\n`);
    }
  }
}
