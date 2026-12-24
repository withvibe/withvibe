import { Injectable } from "@nestjs/common";
import { GLOBAL_SCOPE_KEY, envScopeKey, workspaceScopeKey, type ScopeIdentity } from "./plugin-scope";
import { PrismaService } from "../prisma/prisma.service";
import { resolveSidecarTarget } from "../docker/sidecar-net";
import { SidecarProxy } from "../docker/sidecar-proxy";
import { PLUGIN_LISTEN_PORT, parsePluginManifest, type PluginManifestT, type PluginScopeT } from "./manifest";

/**
 * HTTP surface of the plugin runtime: registers one SidecarProxy route per
 * plugin (scope-prefixed), resolves a running instance's host:port for the
 * proxy, enforces membership per scope, and builds the viewer URLs the web
 * UI iframes load.
 */
@Injectable()
export class PluginProxyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sidecarProxy: SidecarProxy
  ) {}

  buildViewerUrl(pluginId: string, identity: ScopeIdentity, uiPath: string = "/"): string {
    let base: string;
    switch (identity.kind) {
      case "env":
        base = `/api/plugins/view/${pluginId}/env/${identity.envId}`;
        break;
      case "workspace":
        base = `/api/plugins/view/${pluginId}/ws/${identity.workspaceId}`;
        break;
      case "global":
        base = `/api/plugins/view/${pluginId}/global/_`;
        break;
    }
    // Append the manifest's uiPath so the browser loads the plugin's
    // actual entry point. uiPath="/" → no suffix (proxy forwards /
    // to upstream); anything else gets appended verbatim so plugin authors
    // can route their iframe load at a non-root path (/ui, /admin, …).
    // The trailing slash on uiPath is intentionally NOT preserved —
    // see SidecarProxy's skipTrailingSlashRedirect note.
    if (uiPath && uiPath !== "/") {
      const normalized = uiPath.startsWith("/") ? uiPath : `/${uiPath}`;
      return base + normalized.replace(/\/+$/, "");
    }
    return base;
  }

  // ── proxy target lookup (called from SidecarProxy via the route) ──────

  /**
   * Resolve a running plugin's host:port for the proxy. `scopeIdSegment` is
   * the URL segment after the scope discriminator (envId / workspaceId /
   * "_" for global).
   */
  async getProxyTarget(pluginId: string, scope: PluginScopeT, scopeIdSegment: string): Promise<string | null> {
    const plugin = await this.prisma.client.pluginDefinition.findUnique({
      where: { id: pluginId },
      select: { manifest: true },
    });
    if (!plugin) return null;
    const manifest = parsePluginManifest(plugin.manifest);
    if (manifest.scope !== scope) return null;
    let scopeKey: string;
    switch (scope) {
      case "env":
        scopeKey = envScopeKey(scopeIdSegment);
        break;
      case "workspace":
        scopeKey = workspaceScopeKey(scopeIdSegment);
        break;
      case "global":
        scopeKey = GLOBAL_SCOPE_KEY;
        break;
    }
    const inst = await this.prisma.client.pluginInstance.findUnique({
      where: { pluginId_scopeKey: { pluginId, scopeKey } },
      select: { containerId: true, hostPort: true, status: true },
    });
    if (!inst) return null;
    return resolveSidecarTarget({
      containerId: inst.containerId,
      status: inst.status,
      publishedPort: inst.hostPort,
      internalPort: PLUGIN_LISTEN_PORT,
    });
  }

  // ── proxy route registration (one route per plugin, scope-prefixed) ───

  registerRoute(defId: string, manifest: PluginManifestT): void {
    const prefix = `/api/plugins/view/${defId}/${manifest.scope === "global" ? "global" : manifest.scope === "workspace" ? "ws" : "env"}/`;
    this.sidecarProxy.addRoute({
      prefix,
      ws: manifest.ui.websocket,
      target: (scopeIdSegment) => this.getProxyTarget(defId, manifest.scope, scopeIdSegment),
      membershipCheck: (scopeIdSegment, userId) => this.checkMembershipForScope(manifest.scope, scopeIdSegment, userId),
      skipTrailingSlashRedirect: true,
    });
  }

  unregisterRoute(pluginId: string): boolean {
    const prefixes = [
      `/api/plugins/view/${pluginId}/env/`,
      `/api/plugins/view/${pluginId}/ws/`,
      `/api/plugins/view/${pluginId}/global/`,
    ];
    let removed = false;
    for (const p of prefixes) {
      if (this.sidecarProxy.removeRoute(p)) removed = true;
    }
    return removed;
  }

  private async checkMembershipForScope(scope: PluginScopeT, scopeIdSegment: string, userId: string): Promise<boolean> {
    switch (scope) {
      case "env": {
        const env = await this.prisma.client.env.findUnique({
          where: { id: scopeIdSegment },
          select: { workspaceId: true, deletedAt: true },
        });
        if (!env || env.deletedAt) return false;
        const member = await this.prisma.client.workspaceMember.findUnique({
          where: {
            workspaceId_userId: {
              workspaceId: env.workspaceId,
              userId,
            },
          },
        });
        return !!member;
      }
      case "workspace": {
        const member = await this.prisma.client.workspaceMember.findUnique({
          where: {
            workspaceId_userId: {
              workspaceId: scopeIdSegment,
              userId,
            },
          },
        });
        return !!member;
      }
      case "global":
        // Authenticated-user-only. Global-scoped plugins are deployment-
        // wide so any user with a valid session can reach the UI.
        return true;
    }
  }
}
