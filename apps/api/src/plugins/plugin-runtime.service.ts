import { Injectable, NotFoundException } from "@nestjs/common";
import {
  PluginInstanceStatus,
  computeScopeKey,
  envScopeKey,
  scopeIdentityFor,
  workspaceScopeKey,
  type ScopeIdentity,
} from "./plugin-scope";
import { ContainerStatus } from "../compute/container-status";
import { execFile } from "child_process";
import { promisify } from "util";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { PrismaService } from "../prisma/prisma.service";
import { composeProjectName } from "../docker/compose-naming";
import { attachToWithvibe } from "../docker/sidecar-net";
import {
  PLUGIN_HEALTH_PATH,
  PLUGIN_LISTEN_PORT,
  parsePluginManifest,
  type PluginManifestT,
  type PluginScopeT,
} from "./manifest";
import { PluginPostgresService } from "./plugin-postgres.service";
import { PluginProxyService } from "./plugin-proxy.service";

const exec = promisify(execFile);

export type PluginViewRow = {
  id: string;
  name: string;
  icon: string | null;
  scope: PluginScopeT;
  status: string;
  error: string | null;
  viewerUrl: string | null;
  enabled: boolean;
};

export type EnvPluginPrefRow = {
  id: string;
  name: string;
  icon: string | null;
  scope: PluginScopeT;
  enabled: boolean;
};

export type StartResult = { ok: true; status: string; viewerUrl: string | null } | { ok: false; error: string };

/** Context assembled by the start admission guards; everything a container launch needs. */
type StartContext = {
  manifest: PluginManifestT;
  identity: ScopeIdentity;
  scopeKey: string;
};

type StartAdmission = ({ ok: true } & StartContext) | { ok: false; refusal: StartResult };

type StorageProvision =
  | { ok: true; dbCredential: string | null; dbSchema: string | null; databaseUrl: string | null }
  | { ok: false; refusal: StartResult };

type ExistingInstance = {
  id: string;
  containerId: string | null;
  status: string;
  dbCredential: string | null;
  dbSchema: string | null;
} | null;

/**
 * Runtime for installed plugins. Scope-aware: a plugin's manifest declares
 * env/workspace/global scope, and the runtime keys its container + storage
 * by that scope so workspace-shared plugins (task boards, team tools) run
 * once per workspace rather than once per env. Storage is similarly
 * scope-keyed when shared-postgres is requested.
 */
@Injectable()
export class PluginRuntimeService {
  constructor(
    @InjectPinoLogger(PluginRuntimeService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly postgres: PluginPostgresService,
    private readonly proxy: PluginProxyService
  ) {}

  // ── per-env-page feed (all scopes, contextualized to this env) ─────────

  /**
   * Bind an env id to the workspace the caller was authorized against. The
   * controller checks workspace *membership*, but env-scoped plugin state is
   * keyed purely by envId — without this a member of workspace A could pass
   * another workspace's envId and read/toggle/stop its plugins. Mirrors the
   * inline guard in start().
   */
  private async assertEnvInWorkspace(envId: string, workspaceId: string): Promise<void> {
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { workspaceId: true, deletedAt: true },
    });
    if (!env || env.deletedAt || env.workspaceId !== workspaceId) {
      throw new NotFoundException("Env not found");
    }
  }

  async listForEnv(envId: string, workspaceId: string): Promise<PluginViewRow[]> {
    await this.assertEnvInWorkspace(envId, workspaceId);
    const enabled = await this.prisma.client.pluginDefinition.findMany({
      where: { enabled: true, workspaceId },
      orderBy: { installedAt: "asc" },
    });
    const prefs = await this.prisma.client.envPluginPreference.findMany({
      where: { envId },
      select: { pluginId: true, enabled: true },
    });
    const prefByPluginId = new Map(prefs.map((p) => [p.pluginId, p.enabled] as const));
    const result: PluginViewRow[] = [];
    for (const p of enabled) {
      const envEnabled = prefByPluginId.get(p.id) ?? p.defaultEnabledInEnv;
      // Sidebar only shows plugins the env has opted into. Disabled plugins
      // are still visible in the "manage" dialog (see listPrefsForEnv).
      if (!envEnabled) continue;
      const manifest = parsePluginManifest(p.manifest);
      const identity = scopeIdentityFor(manifest.scope, envId, workspaceId);
      const scopeKey = computeScopeKey(identity);
      const inst = await this.prisma.client.pluginInstance.findUnique({
        where: { pluginId_scopeKey: { pluginId: p.id, scopeKey } },
        select: { status: true, error: true },
      });
      const status = inst?.status ?? "stopped";
      result.push({
        id: p.id,
        name: manifest.name,
        icon: manifest.icon ?? null,
        scope: manifest.scope,
        status,
        error: inst?.error ?? null,
        viewerUrl:
          status === PluginInstanceStatus.Running ? this.proxy.buildViewerUrl(p.id, identity, manifest.ui.path) : null,
        enabled: true,
      });
    }
    return result;
  }

  /**
   * Plugins available to this env with their current enable/disable state.
   * Powers the sidebar's "manage plugins" dialog. Includes both enabled and
   * disabled plugins so the user can flip them; admin-disabled plugins
   * (PluginDefinition.enabled=false) are excluded entirely.
   */
  async listPrefsForEnv(envId: string, workspaceId: string): Promise<EnvPluginPrefRow[]> {
    await this.assertEnvInWorkspace(envId, workspaceId);
    const defs = await this.prisma.client.pluginDefinition.findMany({
      where: { enabled: true, workspaceId },
      orderBy: { installedAt: "asc" },
    });
    const prefs = await this.prisma.client.envPluginPreference.findMany({
      where: { envId },
      select: { pluginId: true, enabled: true },
    });
    const prefByPluginId = new Map(prefs.map((p) => [p.pluginId, p.enabled] as const));
    return defs.map((p) => {
      const manifest = parsePluginManifest(p.manifest);
      return {
        id: p.id,
        name: manifest.name,
        icon: manifest.icon ?? null,
        scope: manifest.scope,
        enabled: prefByPluginId.get(p.id) ?? p.defaultEnabledInEnv,
      };
    });
  }

  /**
   * Toggle a plugin on/off for a specific env. For env-scoped plugins,
   * disabling also stops + removes that env's container (the data, including
   * any provisioned postgres schema, is kept so re-enabling reattaches it).
   * For workspace/global plugins this only affects UI visibility — the
   * shared container keeps running.
   */
  async setEnabledForEnv(
    envId: string,
    workspaceId: string,
    pluginId: string,
    enabled: boolean
  ): Promise<EnvPluginPrefRow> {
    await this.assertEnvInWorkspace(envId, workspaceId);
    const plugin = await this.prisma.client.pluginDefinition.findUnique({
      where: { id: pluginId },
      select: { id: true, manifest: true, enabled: true, workspaceId: true },
    });
    if (!plugin || !plugin.enabled || plugin.workspaceId !== workspaceId) {
      throw new NotFoundException(`Plugin ${pluginId} not installed`);
    }
    const manifest = parsePluginManifest(plugin.manifest);
    await this.prisma.client.envPluginPreference.upsert({
      where: { envId_pluginId: { envId, pluginId } },
      create: { envId, pluginId, enabled },
      update: { enabled },
    });
    // env-scoped: tear down the container when disabled. Data is kept on the
    // PluginInstance row (containerId/hostPort nulled) so re-enabling
    // restarts the same instance and reuses any shared-postgres credentials.
    if (!enabled && manifest.scope === "env") {
      await this.stopForEnvPage(pluginId, envId, workspaceId).catch((err) => {
        this.logger.warn(
          `Failed to stop env-scoped plugin ${pluginId} on disable (env=${envId}): ${err instanceof Error ? err.message : String(err)}`
        );
      });
    }
    return {
      id: plugin.id,
      name: manifest.name,
      icon: manifest.icon ?? null,
      scope: manifest.scope,
      enabled,
    };
  }

  /**
   * Lightweight check used by chat-context (agent MCP discovery) so disabled
   * plugins don't expose their tools. Returns true if the plugin is admin-
   * enabled AND this env has it enabled (or falls back to the plugin's
   * defaultEnabledInEnv when no row exists).
   */
  async isPluginEnabledForEnv(pluginId: string, envId: string): Promise<boolean> {
    const def = await this.prisma.client.pluginDefinition.findUnique({
      where: { id: pluginId },
      select: { enabled: true, defaultEnabledInEnv: true },
    });
    if (!def || !def.enabled) return false;
    const pref = await this.prisma.client.envPluginPreference.findUnique({
      where: { envId_pluginId: { envId, pluginId } },
      select: { enabled: true },
    });
    return pref?.enabled ?? def.defaultEnabledInEnv;
  }

  // ── start / stop ────────────────────────────────────────────────────────

  /**
   * In-flight de-duplication per (plugin, scope). The panel UI mounts + polls,
   * so concurrent start calls for the same scope are common; without this,
   * each one passes the "is a container already running?" check before any of
   * them has spawned, and every call spawns its own container — the instance
   * row only remembers the last one, leaking the rest (seen as N healthy
   * walkthrough containers for one scopeKey after a docker restart).
   */
  private readonly startInflight = new Map<string, Promise<StartResult>>();

  async start(envId: string, pluginId: string, workspaceId: string): Promise<StartResult> {
    // envId is part of the key: for env-scoped plugins it IS the scope, and
    // for workspace/global plugins concurrent calls from different envs are
    // rare enough that an extra alive-check round-trip is fine.
    const lockKey = `${pluginId}:${envId}:${workspaceId}`;
    const inflight = this.startInflight.get(lockKey);
    if (inflight) return inflight;
    const run = this.startImpl(envId, pluginId, workspaceId).finally(() => this.startInflight.delete(lockKey));
    this.startInflight.set(lockKey, run);
    return run;
  }

  private async startImpl(envId: string, pluginId: string, workspaceId: string): Promise<StartResult> {
    const admission = await this.admitStart(envId, pluginId, workspaceId);
    if (!admission.ok) return admission.refusal;
    const { manifest, identity, scopeKey } = admission;

    // Reuse a live container if one is already running for this scope.
    const existing = await this.prisma.client.pluginInstance.findUnique({
      where: { pluginId_scopeKey: { pluginId, scopeKey } },
    });
    const reused = await this.reuseLiveContainer(existing, pluginId, identity, manifest);
    if (reused) return reused;

    // Sweep any other containers carrying this scope's labels. The instance
    // row only tracks one containerId, so a crashed daemon / past race can
    // leave healthy-but-orphaned siblings the row knows nothing about; left
    // alone they pile up and the bridge talks to none of them.
    await this.stopScopeOrphans(pluginId, scopeKey);

    // Network selection: env-scoped joins env compose net; others join
    // only `withvibe` (via attachToWithvibe later).
    const networkSelection = await this.selectNetwork(manifest, envId);
    if (!networkSelection.ok) return networkSelection.refusal;
    const network = networkSelection.network;

    await this.upsertInstance(identity, pluginId, {
      status: PluginInstanceStatus.Starting,
      error: null,
    });

    const storage = await this.provisionStorageIfDeclared(manifest, identity, pluginId, scopeKey, existing);
    if (!storage.ok) return storage.refusal;
    const { dbCredential, dbSchema, databaseUrl } = storage;

    try {
      return await this.runPluginContainer({
        envId,
        workspaceId,
        pluginId,
        manifest,
        identity,
        scopeKey,
        network,
        databaseUrl,
        dbCredential,
        dbSchema,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.upsertInstance(identity, pluginId, {
        containerId: null,
        hostPort: null,
        status: PluginInstanceStatus.Error,
        error: msg,
      });
      return { ok: false, error: msg };
    }
  }

  /** Guard clauses ahead of any side effect: env exists + is ours, plugin is
   *  installed + enabled, the env opted in, and env-scoped plugins only start
   *  against a running env. */
  private async admitStart(envId: string, pluginId: string, workspaceId: string): Promise<StartAdmission> {
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: {
        id: true,
        workspaceId: true,
        containerStatus: true,
        deletedAt: true,
      },
    });
    if (!env || env.deletedAt || env.workspaceId !== workspaceId) {
      return { ok: false, refusal: { ok: false, error: "Env not found" } };
    }

    const plugin = await this.prisma.client.pluginDefinition.findUnique({
      where: { id: pluginId },
    });
    if (!plugin || !plugin.enabled || plugin.workspaceId !== workspaceId) {
      return { ok: false, refusal: { ok: false, error: "Plugin not installed or disabled" } };
    }
    // Honor the per-env preference. Don't spawn a container for a plugin
    // the env explicitly disabled — start would otherwise be a backdoor
    // around the toggle.
    if (!(await this.isPluginEnabledForEnv(pluginId, envId))) {
      return { ok: false, refusal: { ok: false, error: "Plugin is disabled for this env" } };
    }
    const manifest = parsePluginManifest(plugin.manifest);
    const identity = scopeIdentityFor(manifest.scope, envId, workspaceId);
    const scopeKey = computeScopeKey(identity);

    // env-scoped plugins live on the env's compose network — env must be
    // running. workspace/global plugins don't depend on a specific env so
    // they can spawn anytime.
    if (manifest.scope === "env" && env.containerStatus !== ContainerStatus.Running) {
      return {
        ok: false,
        refusal: {
          ok: false,
          error: "Env must be running before starting env-scoped plugins.",
        },
      };
    }
    return { ok: true, manifest, identity, scopeKey };
  }

  /** Returns the success result when the tracked container is still alive;
   *  removes a dead tracked container and returns null so start proceeds. */
  private async reuseLiveContainer(
    existing: ExistingInstance,
    pluginId: string,
    identity: ScopeIdentity,
    manifest: PluginManifestT
  ): Promise<StartResult | null> {
    if (!existing?.containerId) return null;
    if (await this.containerAlive(existing.containerId)) {
      if (existing.status !== PluginInstanceStatus.Running) {
        await this.prisma.client.pluginInstance.update({
          where: { id: existing.id },
          data: { status: PluginInstanceStatus.Running, error: null },
        });
      }
      return {
        ok: true,
        status: PluginInstanceStatus.Running,
        viewerUrl: this.proxy.buildViewerUrl(pluginId, identity, manifest.ui.path),
      };
    }
    await this.hardStop(existing.containerId).catch(() => {});
    return null;
  }

  private async selectNetwork(
    manifest: PluginManifestT,
    envId: string
  ): Promise<{ ok: true; network: string | null } | { ok: false; refusal: StartResult }> {
    if (manifest.scope !== "env") return { ok: true, network: null };
    const project = composeProjectName(envId);
    const network = await this.findEnvNetwork(project);
    if (!network) {
      return {
        ok: false,
        refusal: {
          ok: false,
          error: `Could not find env compose network (project=${project}). Start the env first.`,
        },
      };
    }
    return { ok: true, network };
  }

  /**
   * Provision shared-postgres storage on first start. Idempotent: a
   * re-start of an existing instance with credentials skips this.
   */
  private async provisionStorageIfDeclared(
    manifest: PluginManifestT,
    identity: ScopeIdentity,
    pluginId: string,
    scopeKey: string,
    existing: ExistingInstance
  ): Promise<StorageProvision> {
    let dbCredential: string | null = existing?.dbCredential ?? null;
    let dbSchema: string | null = existing?.dbSchema ?? null;
    let databaseUrl: string | null = null;
    if (manifest.storage.kind === "shared-postgres") {
      if (dbCredential && dbSchema) {
        const password = this.postgres.decrypt(dbCredential);
        databaseUrl = this.postgres.buildDatabaseUrl(dbSchema, password, dbSchema);
      } else {
        try {
          const provisioned = await this.postgres.provisionStorage({
            pluginId,
            scopeKey,
          });
          dbCredential = this.postgres.encrypt(provisioned.password);
          dbSchema = provisioned.schema;
          databaseUrl = this.postgres.buildDatabaseUrl(provisioned.role, provisioned.password, provisioned.schema);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await this.upsertInstance(identity, pluginId, {
            status: PluginInstanceStatus.Error,
            error: `Failed to provision plugin storage: ${msg}`,
          });
          return {
            ok: false,
            refusal: {
              ok: false,
              error: `Failed to provision plugin storage: ${msg}`,
            },
          };
        }
      }
    }
    return { ok: true, dbCredential, dbSchema, databaseUrl };
  }

  private buildDockerRunArgs(input: {
    envId: string;
    workspaceId: string;
    pluginId: string;
    manifest: PluginManifestT;
    scopeKey: string;
    network: string | null;
    databaseUrl: string | null;
    dbSchema: string | null;
  }): string[] {
    const { envId, workspaceId, pluginId, manifest, scopeKey, network, databaseUrl, dbSchema } = input;
    const args: string[] = ["run", "--rm", "-d"];
    if (network) {
      args.push("--network", network);
    }
    args.push(
      "--label",
      `com.withvibe.plugin=${pluginId}`,
      "--label",
      `com.withvibe.scope=${manifest.scope}`,
      "--label",
      `com.withvibe.scope-key=${scopeKey}`
    );
    if (manifest.scope === "env") {
      args.push("--label", `com.withvibe.env=${envId}`);
    } else if (manifest.scope === "workspace") {
      args.push("--label", `com.withvibe.workspace=${workspaceId}`);
    }
    // System-managed env injection. Plugins receive these unconditionally;
    // anything else they need is the plugin author's responsibility (their
    // own auth UI, their own secret storage). DATABASE_URL + PGSCHEMA are
    // only set when the plugin declared `storage: { kind: shared-postgres }`.
    args.push("-e", `ENV_ID=${envId}`);
    args.push("-e", `WORKSPACE_ID=${workspaceId}`);
    if (databaseUrl) {
      args.push("-e", `DATABASE_URL=${databaseUrl}`);
      if (dbSchema) args.push("-e", `PGSCHEMA=${dbSchema}`);
    }
    args.push("-p", `127.0.0.1:0:${PLUGIN_LISTEN_PORT}`);
    args.push(manifest.image);
    return args;
  }

  private async runPluginContainer(input: {
    envId: string;
    workspaceId: string;
    pluginId: string;
    manifest: PluginManifestT;
    identity: ScopeIdentity;
    scopeKey: string;
    network: string | null;
    databaseUrl: string | null;
    dbCredential: string | null;
    dbSchema: string | null;
  }): Promise<StartResult> {
    const { pluginId, identity, scopeKey, dbCredential, dbSchema } = input;
    const args = this.buildDockerRunArgs(input);

    const { stdout: cidRaw } = await exec("docker", args, {
      timeout: 60_000,
    });
    const containerId = cidRaw.trim();
    if (!containerId) {
      throw new Error("docker run returned empty container id");
    }

    await attachToWithvibe(containerId);
    const port = await this.resolvePublishedPort(containerId, PLUGIN_LISTEN_PORT);
    if (!port) {
      await this.hardStop(containerId).catch(() => {});
      throw new Error("Failed to resolve published port for plugin container");
    }

    await this.pollHealth(`127.0.0.1:${port}`, PLUGIN_HEALTH_PATH).catch((err) => {
      this.logger.warn(
        `Health check did not pass within window for ${pluginId} (scope ${scopeKey}): ${err instanceof Error ? err.message : String(err)}`
      );
    });

    await this.upsertInstance(identity, pluginId, {
      containerId,
      hostPort: port,
      status: PluginInstanceStatus.Running,
      error: null,
      startedAt: new Date(),
      dbCredential,
      dbSchema,
    });
    this.logger.info(
      `Started plugin ${pluginId} scope=${scopeKey} (container ${containerId.slice(0, 12)}, port ${port})`
    );
    return {
      ok: true,
      status: PluginInstanceStatus.Running,
      viewerUrl: this.proxy.buildViewerUrl(pluginId, identity),
    };
  }

  async stop(pluginId: string, scopeKey: string): Promise<{ ok: true }> {
    const inst = await this.prisma.client.pluginInstance.findUnique({
      where: { pluginId_scopeKey: { pluginId, scopeKey } },
    });
    if (inst?.containerId) {
      await this.hardStop(inst.containerId).catch((err) => {
        this.logger.warn(
          `Failed to remove plugin container ${inst.containerId} for ${pluginId}@${scopeKey}: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    }
    if (inst) {
      await this.prisma.client.pluginInstance.update({
        where: { id: inst.id },
        data: {
          containerId: null,
          hostPort: null,
          status: PluginInstanceStatus.Stopped,
          error: null,
        },
      });
    }
    return { ok: true };
  }

  /**
   * Stop the (pluginId, scope=env, env=<envId>) plugin if one is running.
   * Convenience for env-page UI which knows envId, not scopeKey.
   */
  async stopForEnvPage(pluginId: string, envId: string, workspaceId: string): Promise<{ ok: true }> {
    await this.assertEnvInWorkspace(envId, workspaceId);
    const plugin = await this.prisma.client.pluginDefinition.findUnique({
      where: { id: pluginId },
      select: { manifest: true },
    });
    if (!plugin) return { ok: true };
    const manifest = parsePluginManifest(plugin.manifest);
    const scopeKey = computeScopeKey(scopeIdentityFor(manifest.scope, envId, workspaceId));
    return this.stop(pluginId, scopeKey);
  }

  /**
   * Called from DockerService stop/rebuild. Only env-scoped instances tied
   * to *this* env are stopped — workspace/global plugins keep running.
   */
  async stopAllForEnv(envId: string): Promise<void> {
    const scopeKey = envScopeKey(envId);
    const instances = await this.prisma.client.pluginInstance.findMany({
      where: { scopeKey, NOT: { containerId: null } },
      select: { pluginId: true },
    });
    for (const i of instances) {
      await this.stop(i.pluginId, scopeKey).catch(() => {});
    }
  }

  /** Workspace deletion path: stop and clean up workspace-scoped plugins. */
  async stopAllForWorkspace(workspaceId: string): Promise<void> {
    const scopeKey = workspaceScopeKey(workspaceId);
    const instances = await this.prisma.client.pluginInstance.findMany({
      where: { scopeKey, NOT: { containerId: null } },
      select: { pluginId: true },
    });
    for (const i of instances) {
      await this.stop(i.pluginId, scopeKey).catch(() => {});
    }
  }

  /** Uninstall path: stop every instance across all scopes. */
  async stopAllInstancesOfPlugin(pluginId: string): Promise<void> {
    const instances = await this.prisma.client.pluginInstance.findMany({
      where: { pluginId, NOT: { containerId: null } },
      select: { scopeKey: true },
    });
    for (const i of instances) {
      await this.stop(pluginId, i.scopeKey).catch(() => {});
    }
  }

  // ── helpers ────────────────────────────────────────────────────────────

  private async upsertInstance(
    identity: ScopeIdentity,
    pluginId: string,
    patch: {
      containerId?: string | null;
      hostPort?: number | null;
      status?: string;
      error?: string | null;
      startedAt?: Date | null;
      dbCredential?: string | null;
      dbSchema?: string | null;
    }
  ) {
    const scopeKey = computeScopeKey(identity);
    const envId = identity.kind === "env" ? identity.envId : null;
    const workspaceId = identity.kind === "workspace" ? identity.workspaceId : null;
    return this.prisma.client.pluginInstance.upsert({
      where: { pluginId_scopeKey: { pluginId, scopeKey } },
      create: {
        pluginId,
        scopeKind: identity.kind,
        scopeKey,
        envId,
        workspaceId,
        containerId: patch.containerId ?? null,
        hostPort: patch.hostPort ?? null,
        status: patch.status ?? "stopped",
        error: patch.error ?? null,
        startedAt: patch.startedAt ?? null,
        dbCredential: patch.dbCredential ?? null,
        dbSchema: patch.dbSchema ?? null,
      },
      update: patch,
    });
  }

  private async findEnvNetwork(project: string): Promise<string | null> {
    try {
      const { stdout } = await exec(
        "docker",
        ["network", "ls", "--filter", `label=com.docker.compose.project=${project}`, "--format", "{{.Name}}"],
        { timeout: 10_000 }
      );
      const names = stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      if (names.length === 0) return null;
      const preferred = names.find((n) => n.endsWith("_default"));
      return preferred || names[0];
    } catch {
      return null;
    }
  }

  private async resolvePublishedPort(containerId: string, internalPort: number): Promise<number | null> {
    try {
      const { stdout } = await exec("docker", ["port", containerId, String(internalPort)], { timeout: 10_000 });
      for (const line of stdout.split("\n")) {
        const m = line.match(/:(\d+)$/);
        if (m) return Number(m[1]);
      }
      return null;
    } catch {
      return null;
    }
  }

  private async containerAlive(id: string): Promise<boolean> {
    try {
      const { stdout } = await exec("docker", ["inspect", "-f", "{{.State.Running}}", id], { timeout: 5_000 });
      return stdout.trim() === "true";
    } catch {
      return false;
    }
  }

  private async hardStop(containerId: string): Promise<void> {
    await exec("docker", ["rm", "-f", containerId], { timeout: 30_000 });
  }

  /** Remove every container labeled for this (plugin, scope) — orphans the
   *  instance row lost track of. Best-effort; failures only get logged. */
  private async stopScopeOrphans(pluginId: string, scopeKey: string): Promise<void> {
    try {
      const { stdout } = await exec(
        "docker",
        [
          "ps",
          "-aq",
          "--filter",
          `label=com.withvibe.plugin=${pluginId}`,
          "--filter",
          `label=com.withvibe.scope-key=${scopeKey}`,
        ],
        { timeout: 15_000 }
      );
      const ids = stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      if (ids.length === 0) return;
      this.logger.warn(`Sweeping ${ids.length} orphaned container(s) for plugin ${pluginId} (${scopeKey})`);
      await exec("docker", ["rm", "-f", ...ids], { timeout: 60_000 }).catch((err) =>
        this.logger.warn(`Orphan sweep failed: ${err instanceof Error ? err.message : String(err)}`)
      );
    } catch (err) {
      this.logger.warn(`Orphan sweep skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async pollHealth(target: string, path: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    const url = `http://${target}${path.startsWith("/") ? path : `/${path}`}`;
    let lastErr: unknown = null;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
        if (res.status < 500) return;
        lastErr = new Error(`status ${res.status}`);
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw lastErr instanceof Error ? lastErr : new Error("health check timeout");
  }
}
