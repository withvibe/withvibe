import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PluginInstanceStatus } from "./plugin-scope";
import { execFile } from "child_process";
import { promisify } from "util";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { ZodError } from "zod";
import { PrismaService } from "../prisma/prisma.service";
import { PluginManifest, parsePluginManifest, type PluginManifestT } from "./manifest";
import { PluginPostgresService } from "./plugin-postgres.service";
import { PluginProxyService } from "./plugin-proxy.service";
import { PluginRuntimeService } from "./plugin-runtime.service";

const exec = promisify(execFile);

export type PluginAdminRow = {
  id: string;
  manifestId: string;
  name: string;
  version: string;
  image: string;
  icon: string | null;
  enabled: boolean;
  defaultEnabledInEnv: boolean;
  installedAt: Date;
  installedBy: string | null;
  manifest: PluginManifestT;
  runningInstances: number;
};

/**
 * The installed-plugin catalog: manifest parsing/validation plus the admin
 * CRUD surface (install, update, uninstall, enable flags, listings). Delegates
 * container teardown to PluginRuntimeService and route (un)registration to
 * PluginProxyService on the mutations that need them.
 */
@Injectable()
export class PluginRegistryService {
  constructor(
    @InjectPinoLogger(PluginRegistryService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly postgres: PluginPostgresService,
    private readonly proxy: PluginProxyService,
    private readonly runtime: PluginRuntimeService
  ) {}

  parseManifest(raw: unknown): PluginManifestT {
    return parsePluginManifest(raw);
  }

  // ── admin: install / uninstall / toggle / list ─────────────────────────

  async listAll(workspaceId: string): Promise<PluginAdminRow[]> {
    const rows = await this.prisma.client.pluginDefinition.findMany({
      where: { workspaceId },
      orderBy: { installedAt: "asc" },
      include: {
        _count: { select: { instances: { where: { status: PluginInstanceStatus.Running } } } },
      },
    });
    return rows.map((p) => ({
      id: p.id,
      manifestId: p.manifestId,
      name: p.name,
      version: p.version,
      image: p.image,
      icon: this.parseManifest(p.manifest).icon ?? null,
      enabled: p.enabled,
      defaultEnabledInEnv: p.defaultEnabledInEnv,
      installedAt: p.installedAt,
      installedBy: p.installedBy,
      manifest: this.parseManifest(p.manifest),
      runningInstances: p._count.instances,
    }));
  }

  async install(
    workspaceId: string,
    manifestText: string,
    installedBy: string | null,
    opts: { forcePull?: boolean } = {}
  ): Promise<PluginAdminRow> {
    if (!manifestText || !manifestText.trim()) {
      throw new BadRequestException("Manifest is empty");
    }
    let raw: unknown;
    try {
      raw = parseYaml(manifestText);
    } catch (err) {
      throw new BadRequestException(
        `Manifest is not valid YAML/JSON: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    let manifest: PluginManifestT;
    try {
      manifest = PluginManifest.parse(raw);
    } catch (err) {
      if (err instanceof ZodError) {
        throw new BadRequestException(
          `Manifest validation failed: ${err.issues
            .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
            .join("; ")}`
        );
      }
      throw err;
    }
    // Image acquisition strategy:
    //   - fresh install: skip pull if already local (dev-loop friendly), else pull.
    //   - update (forcePull): always try pull so a moving tag (e.g. :latest)
    //     refreshes; if pull fails (e.g. local/* dev image with no registry),
    //     tolerate it as long as the image exists locally.
    const alreadyLocal = await exec("docker", ["image", "inspect", manifest.image])
      .then(() => true)
      .catch(() => false);
    if (opts.forcePull) {
      try {
        await exec("docker", ["pull", manifest.image], {
          timeout: 5 * 60 * 1000,
        });
      } catch (err) {
        if (!alreadyLocal) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new BadRequestException(
            `Failed to pull image ${manifest.image}: ${msg.split("\n").slice(0, 3).join(" ")}`
          );
        }
        this.logger.info(`Pull failed for ${manifest.image} but image exists locally; continuing (dev-loop path)`);
      }
    } else if (!alreadyLocal) {
      try {
        await exec("docker", ["pull", manifest.image], {
          timeout: 5 * 60 * 1000,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new BadRequestException(
          `Failed to pull image ${manifest.image}: ${msg.split("\n").slice(0, 3).join(" ")}`
        );
      }
    }
    const def = await this.prisma.client.pluginDefinition.upsert({
      where: { workspaceId_manifestId: { workspaceId, manifestId: manifest.id } },
      create: {
        workspaceId,
        manifestId: manifest.id,
        name: manifest.name,
        version: manifest.version,
        image: manifest.image,
        manifest,
        enabled: true,
        // defaultEnabledInEnv defaults to true via the Prisma column default.
        // It's an admin preference, not a manifest field — preserve whatever
        // the admin set on subsequent re-installs (covered by update below).
        installedBy,
      },
      update: {
        name: manifest.name,
        version: manifest.version,
        image: manifest.image,
        manifest,
      },
    });
    // Routes are keyed by the surrogate definition id (globally unique), so
    // the same plugin installed in two workspaces gets two independent routes.
    this.proxy.registerRoute(def.id, manifest);
    this.logger.info(
      `Installed plugin ${manifest.id}@${manifest.version} (def ${def.id}) ws=${workspaceId} scope=${manifest.scope} storage=${manifest.storage.kind} (image ${manifest.image}) by ${installedBy ?? "<unknown>"}`
    );
    const rows = await this.listAll(workspaceId);
    const row = rows.find((r) => r.id === def.id);
    if (!row) throw new Error("install: row vanished post-upsert");
    return row;
  }

  // ── admin: update existing plugin manifest / image ─────────────────────

  /**
   * Re-install a plugin with a new manifest. The plugin id in the manifest
   * must match the URL param — changing the id is "install a new plugin"
   * (and would orphan instances of the original). Stops running instances
   * before swapping the definition so the next start picks up the new image
   * cleanly; the operator restarts envs from their plugin panels.
   */
  async update(
    workspaceId: string,
    pluginId: string,
    manifestText: string,
    installedBy: string | null
  ): Promise<PluginAdminRow> {
    const existing = await this.prisma.client.pluginDefinition.findUnique({
      where: { id: pluginId },
    });
    if (!existing || existing.workspaceId !== workspaceId) {
      throw new NotFoundException(`Plugin ${pluginId} not installed`);
    }
    // Pre-parse to catch id mismatch before we touch any state. The full
    // install() call below re-validates and is the source of truth.
    let parsed: unknown;
    try {
      parsed = parseYaml(manifestText);
    } catch (err) {
      throw new BadRequestException(
        `Manifest is not valid YAML/JSON: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    const probe = PluginManifest.safeParse(parsed);
    if (probe.success && probe.data.id !== existing.manifestId) {
      throw new BadRequestException(
        `Manifest id "${probe.data.id}" does not match the installed plugin "${existing.manifestId}". Changing the id is an install, not an update — uninstall the old plugin first.`
      );
    }
    await this.runtime.stopAllInstancesOfPlugin(pluginId);
    return this.install(workspaceId, manifestText, installedBy, {
      forcePull: true,
    });
  }

  /**
   * Return the stored manifest as YAML text so the admin editor can preload
   * it. We round-trip through `yaml` so the output keeps the editor's
   * native format even though we store JSON in Prisma.
   */
  async getManifestText(workspaceId: string, pluginId: string): Promise<{ manifestText: string }> {
    const plugin = await this.prisma.client.pluginDefinition.findUnique({
      where: { id: pluginId },
      select: { manifest: true, workspaceId: true },
    });
    if (!plugin || plugin.workspaceId !== workspaceId) {
      throw new NotFoundException(`Plugin ${pluginId} not installed`);
    }
    const yamlText = stringifyYaml(plugin.manifest, { indent: 2 });
    return { manifestText: yamlText };
  }

  async uninstall(workspaceId: string, pluginId: string): Promise<{ ok: true }> {
    const plugin = await this.prisma.client.pluginDefinition.findUnique({
      where: { id: pluginId },
    });
    if (!plugin || plugin.workspaceId !== workspaceId) {
      throw new NotFoundException(`Plugin ${pluginId} not installed`);
    }
    await this.runtime.stopAllInstancesOfPlugin(pluginId);
    // Drop any provisioned postgres storage. Done after stop so containers
    // aren't holding open connections during DROP SCHEMA.
    const instances = await this.prisma.client.pluginInstance.findMany({
      where: { pluginId, NOT: { dbSchema: null } },
      select: { dbSchema: true },
    });
    for (const inst of instances) {
      if (inst.dbSchema) {
        await this.postgres
          .dropStorage(inst.dbSchema, inst.dbSchema)
          .catch((err) => this.logger.warn(`Failed to drop plugin schema ${inst.dbSchema}: ${err}`));
      }
    }
    this.proxy.unregisterRoute(pluginId);
    await this.prisma.client.pluginDefinition.delete({
      where: { id: pluginId },
    });
    this.logger.info(`Uninstalled plugin ${pluginId}`);
    return { ok: true };
  }

  /**
   * Admin-side mutation. Accepts any subset of {enabled, defaultEnabledInEnv}.
   * `enabled=false` tears down every running instance + unregisters the
   * proxy route; flipping back to true re-registers it. `defaultEnabledInEnv`
   * only affects envs that don't have an explicit EnvPluginPreference row
   * yet, so flipping it is cheap and reversible.
   */
  async updateAdminFlags(
    workspaceId: string,
    pluginId: string,
    patch: { enabled?: boolean; defaultEnabledInEnv?: boolean }
  ): Promise<PluginAdminRow> {
    const plugin = await this.prisma.client.pluginDefinition.findUnique({
      where: { id: pluginId },
    });
    if (!plugin || plugin.workspaceId !== workspaceId) {
      throw new NotFoundException(`Plugin ${pluginId} not installed`);
    }
    const data: { enabled?: boolean; defaultEnabledInEnv?: boolean } = {};
    if (patch.enabled !== undefined && patch.enabled !== plugin.enabled) {
      data.enabled = patch.enabled;
    }
    if (patch.defaultEnabledInEnv !== undefined && patch.defaultEnabledInEnv !== plugin.defaultEnabledInEnv) {
      data.defaultEnabledInEnv = patch.defaultEnabledInEnv;
    }
    if (Object.keys(data).length === 0) {
      throw new ConflictException("No changes");
    }
    if (data.enabled === false) {
      await this.runtime.stopAllInstancesOfPlugin(pluginId);
      this.proxy.unregisterRoute(pluginId);
    }
    await this.prisma.client.pluginDefinition.update({
      where: { id: pluginId },
      data,
    });
    if (data.enabled === true) {
      this.proxy.registerRoute(plugin.id, this.parseManifest(plugin.manifest));
    }
    this.logger.info(`Plugin ${pluginId} updated: ${JSON.stringify(data)}`);
    const rows = await this.listAll(workspaceId);
    const row = rows.find((r) => r.id === pluginId);
    if (!row) throw new Error("updateAdminFlags: row vanished post-update");
    return row;
  }

  async listEnabled(): Promise<{ id: string; manifest: PluginManifestT }[]> {
    const rows = await this.prisma.client.pluginDefinition.findMany({
      where: { enabled: true },
      select: { id: true, manifest: true },
      orderBy: { installedAt: "asc" },
    });
    const out: { id: string; manifest: PluginManifestT }[] = [];
    for (const r of rows) {
      try {
        out.push({ id: r.id, manifest: this.parseManifest(r.manifest) });
      } catch (err) {
        // Don't let one broken row poison boot. Logs so the admin can fix it
        // by re-installing the plugin via /admin/plugins/new.
        this.logger.warn(
          `Skipping plugin ${r.id} — stored manifest doesn't validate: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    return out;
  }
}
