import { Injectable } from "@nestjs/common";
import type { PluginManifestT, PluginScopeT } from "./manifest";
import { PluginRegistryService, type PluginAdminRow } from "./plugin-registry.service";
import {
  PluginRuntimeService,
  type EnvPluginPrefRow,
  type PluginViewRow,
  type StartResult,
} from "./plugin-runtime.service";
import { PluginProxyService } from "./plugin-proxy.service";

// Row/result shapes kept re-exported from here so existing importers of
// plugins.service.ts keep compiling after the registry/runtime/proxy split.
export type { PluginAdminRow } from "./plugin-registry.service";
export type { EnvPluginPrefRow, PluginViewRow, StartResult } from "./plugin-runtime.service";

/**
 * Thin facade over the plugin subsystem. Every public method keeps its
 * pre-split signature and delegates to the focused service that owns it:
 *   - PluginRegistryService — manifest parsing + admin CRUD over PluginDefinition
 *   - PluginRuntimeService  — container lifecycle + per-env feed/preferences
 *   - PluginProxyService    — SidecarProxy routes, target resolution, viewer URLs
 * Mirrors the ManagedAdmissionService composition pattern (cloud/billing).
 */
@Injectable()
export class PluginsService {
  constructor(
    private readonly registry: PluginRegistryService,
    private readonly runtime: PluginRuntimeService,
    private readonly proxy: PluginProxyService
  ) {}

  // ── registry: manifest parsing + admin CRUD ─────────────────────────────

  parseManifest(raw: unknown): PluginManifestT {
    return this.registry.parseManifest(raw);
  }

  listAll(workspaceId: string): Promise<PluginAdminRow[]> {
    return this.registry.listAll(workspaceId);
  }

  install(
    workspaceId: string,
    manifestText: string,
    installedBy: string | null,
    opts: { forcePull?: boolean } = {}
  ): Promise<PluginAdminRow> {
    return this.registry.install(workspaceId, manifestText, installedBy, opts);
  }

  update(
    workspaceId: string,
    pluginId: string,
    manifestText: string,
    installedBy: string | null
  ): Promise<PluginAdminRow> {
    return this.registry.update(workspaceId, pluginId, manifestText, installedBy);
  }

  getManifestText(workspaceId: string, pluginId: string): Promise<{ manifestText: string }> {
    return this.registry.getManifestText(workspaceId, pluginId);
  }

  uninstall(workspaceId: string, pluginId: string): Promise<{ ok: true }> {
    return this.registry.uninstall(workspaceId, pluginId);
  }

  updateAdminFlags(
    workspaceId: string,
    pluginId: string,
    patch: { enabled?: boolean; defaultEnabledInEnv?: boolean }
  ): Promise<PluginAdminRow> {
    return this.registry.updateAdminFlags(workspaceId, pluginId, patch);
  }

  listEnabled(): Promise<{ id: string; manifest: PluginManifestT }[]> {
    return this.registry.listEnabled();
  }

  // ── runtime: per-env feed + container lifecycle ─────────────────────────

  listForEnv(envId: string, workspaceId: string): Promise<PluginViewRow[]> {
    return this.runtime.listForEnv(envId, workspaceId);
  }

  listPrefsForEnv(envId: string, workspaceId: string): Promise<EnvPluginPrefRow[]> {
    return this.runtime.listPrefsForEnv(envId, workspaceId);
  }

  setEnabledForEnv(envId: string, workspaceId: string, pluginId: string, enabled: boolean): Promise<EnvPluginPrefRow> {
    return this.runtime.setEnabledForEnv(envId, workspaceId, pluginId, enabled);
  }

  isPluginEnabledForEnv(pluginId: string, envId: string): Promise<boolean> {
    return this.runtime.isPluginEnabledForEnv(pluginId, envId);
  }

  start(envId: string, pluginId: string, workspaceId: string): Promise<StartResult> {
    return this.runtime.start(envId, pluginId, workspaceId);
  }

  stop(pluginId: string, scopeKey: string): Promise<{ ok: true }> {
    return this.runtime.stop(pluginId, scopeKey);
  }

  stopForEnvPage(pluginId: string, envId: string, workspaceId: string): Promise<{ ok: true }> {
    return this.runtime.stopForEnvPage(pluginId, envId, workspaceId);
  }

  stopAllForEnv(envId: string): Promise<void> {
    return this.runtime.stopAllForEnv(envId);
  }

  stopAllForWorkspace(workspaceId: string): Promise<void> {
    return this.runtime.stopAllForWorkspace(workspaceId);
  }

  stopAllInstancesOfPlugin(pluginId: string): Promise<void> {
    return this.runtime.stopAllInstancesOfPlugin(pluginId);
  }

  // ── proxy: route registration + target/URL resolution ───────────────────

  getProxyTarget(pluginId: string, scope: PluginScopeT, scopeIdSegment: string): Promise<string | null> {
    return this.proxy.getProxyTarget(pluginId, scope, scopeIdSegment);
  }

  registerRoute(defId: string, manifest: PluginManifestT): void {
    this.proxy.registerRoute(defId, manifest);
  }

  unregisterRoute(pluginId: string): boolean {
    return this.proxy.unregisterRoute(pluginId);
  }
}
