import { z } from "zod";

/** Lifecycle verbs for the per-env sidecars (QA browser, DB viewer, code server/tunnel). */
export const SidecarAction = { Start: "start", Stop: "stop" } as const;
export type SidecarAction = (typeof SidecarAction)[keyof typeof SidecarAction];

export const sidecarActionSchema = z.object({
  action: z.enum([SidecarAction.Start, SidecarAction.Stop], { error: "action must be 'start' or 'stop'" }),
});
export type SidecarActionDto = z.infer<typeof sidecarActionSchema>;

/**
 * Env/service lifecycle. `restart` only exists per-service — the env has no
 * meaningful single-call restart today; that cross-field rule stays in the
 * controller, which knows whether a service was named.
 */
export const EnvAction = { Start: "start", Stop: "stop", Restart: "restart", Rebuild: "rebuild" } as const;
export type EnvAction = (typeof EnvAction)[keyof typeof EnvAction];

const SERVICE_NAME_RE = /^[a-zA-Z0-9_-]+$/;

export const envActionSchema = z.object({
  action: z.enum([EnvAction.Start, EnvAction.Stop, EnvAction.Restart, EnvAction.Rebuild], {
    error: "action must be one of: start, stop, restart, rebuild",
  }),
  service: z.string().trim().regex(SERVICE_NAME_RE, "invalid service name").optional(),
});
export type EnvActionDto = z.infer<typeof envActionSchema>;

export const wsTokenSchema = z.object({
  envId: z.string({ error: "envId required" }).min(1, "envId required").max(100),
});
export type WsTokenDto = z.infer<typeof wsTokenSchema>;
