import { z } from "zod";
import { ChatEngine, ComputeTarget, EnvStatus, FargateDestination, QaBrowserMode, RoutingMode } from "@withvibe/db";
import { patchText } from "../../common/zod-fields";
import { isModelChoice } from "../../chat/models";

/** Per-env repo selection; a blank baseBranch falls back to the configured default. */
const repoSelection = z
  .object({
    id: z.string().min(1),
    baseBranch: patchText(250),
  })
  .transform((repo) => ({ id: repo.id, baseBranch: repo.baseBranch ?? null }));

/**
 * composeFile on create: non-blank string = use it verbatim (NOT trimmed —
 * YAML is whitespace-sensitive), blank/null/absent = no custom compose.
 */
const composeFileOrNull = z
  .string()
  .nullable()
  .optional()
  .transform((value) => (typeof value === "string" && value.trim() ? value : null));

export const createEnvSchema = z.object({
  title: z.string({ error: "Title is required" }).trim().min(1, "Title is required").max(300),
  description: patchText(5000),
  repos: z.array(repoSelection).optional(),
  composeFile: composeFileOrNull,
  templateId: patchText(100),
  templateVars: z.record(z.string(), z.string()).optional(),
  routingMode: z.enum(RoutingMode).optional(),
  routingBaseDomain: patchText(250),
  qaBrowserMode: z.enum(QaBrowserMode).optional(),
  computeTarget: z.enum(ComputeTarget).optional(),
  fargateDestination: z.enum(FargateDestination).default(FargateDestination.byoc),
  managedSizeId: z.string().optional(),
  // The service-spec parser (EnvSpecService) owns this structure and its errors.
  serviceSpec: z.unknown().optional(),
});
export type CreateEnvDto = z.infer<typeof createEnvSchema>;

export const updateEnvSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(300).optional(),
  description: patchText(5000),
  status: z.enum(EnvStatus).optional(),
  // Tri-state: absent = untouched, null/blank = detach custom compose,
  // string = replace (verbatim — YAML is whitespace-sensitive).
  composeFile: z.string().nullable().optional(),
  repos: z.array(repoSelection).optional(),
  chatEngine: z.enum(ChatEngine).optional(),
  qaBrowserMode: z.enum(QaBrowserMode).optional(),
  // null = inherit workspace default; "auto" or a concrete model id pins this env.
  modelChoice: z.string().refine(isModelChoice, "Unknown model").nullable().optional(),
  // null = inherit workspace/deployment; true/false force Claude Bypass Permissions.
  sandboxBypass: z.boolean().nullable().optional(),
  serviceSpec: z.unknown().optional(),
});
export type UpdateEnvDto = z.infer<typeof updateEnvSchema>;
