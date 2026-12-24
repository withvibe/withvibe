import type { PluginScopeT } from "./manifest";

/**
 * PluginInstance.status is a plain String column — this is its closed set.
 */
export const PluginInstanceStatus = {
  Starting: "starting",
  Running: "running",
  Stopped: "stopped",
  Error: "error",
} as const;
export type PluginInstanceStatus = (typeof PluginInstanceStatus)[keyof typeof PluginInstanceStatus];

/**
 * The scopeKey wire format ("env:<id>" / "ws:<id>" / "global") is persisted in
 * PluginInstance rows and baked into container labels — these helpers are its
 * single definition site.
 */
export function envScopeKey(envId: string): string {
  return `env:${envId}`;
}
export function workspaceScopeKey(workspaceId: string): string {
  return `ws:${workspaceId}`;
}
export const GLOBAL_SCOPE_KEY = "global";

/**
 * A fully resolved scope: which concrete env/workspace (or the deployment as
 * a whole) a plugin instance is keyed by. Derived from the manifest's scope
 * plus the calling env/workspace context.
 */
export type ScopeIdentity =
  { kind: "env"; envId: string } | { kind: "workspace"; workspaceId: string } | { kind: "global" };

export function computeScopeKey(identity: ScopeIdentity): string {
  switch (identity.kind) {
    case "env":
      return envScopeKey(identity.envId);
    case "workspace":
      return workspaceScopeKey(identity.workspaceId);
    case "global":
      return GLOBAL_SCOPE_KEY;
  }
}

export function scopeIdentityFor(scope: PluginScopeT, envId: string, workspaceId: string): ScopeIdentity {
  switch (scope) {
    case "env":
      return { kind: "env", envId };
    case "workspace":
      return { kind: "workspace", workspaceId };
    case "global":
      return { kind: "global" };
  }
}
