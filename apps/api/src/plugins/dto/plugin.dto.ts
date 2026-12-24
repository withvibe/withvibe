import { z } from "zod";

export const installPluginSchema = z.object({
  manifestText: z.string().min(1),
});
export type InstallPluginDto = z.infer<typeof installPluginSchema>;

export const installFromUrlSchema = z.object({
  manifestUrl: z.string().url(),
});
export type InstallFromUrlDto = z.infer<typeof installFromUrlSchema>;

export const installFromMarketplaceSchema = z.object({
  slug: z
    .string()
    .min(3)
    .max(120)
    .regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/),
  version: z.string().min(1).max(40).optional(),
});
export type InstallFromMarketplaceDto = z.infer<typeof installFromMarketplaceSchema>;

/**
 * PATCH accepts either field; at least one must be present. Lets admins flip
 * the per-env default without touching `enabled` (and vice-versa).
 */
export const patchPluginSchema = z
  .object({
    enabled: z.boolean().optional(),
    defaultEnabledInEnv: z.boolean().optional(),
  })
  .refine((flags) => flags.enabled !== undefined || flags.defaultEnabledInEnv !== undefined, {
    message: "Pass at least one of: enabled, defaultEnabledInEnv",
  });
export type PatchPluginDto = z.infer<typeof patchPluginSchema>;

export const togglePluginSchema = z.object({ enabled: z.boolean() });
export type TogglePluginDto = z.infer<typeof togglePluginSchema>;
