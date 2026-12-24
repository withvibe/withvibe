import { z } from "zod";
import { QaBrowserMode, RoutingMode } from "@withvibe/db";
import { patchText } from "../../common/zod-fields";
import {
  normalizeTemplateSlug,
  parseTemplateAssets,
  parseTemplateRepos,
  parseTemplateServices,
  parseTemplateVariables,
} from "../template.types";

/**
 * Template DTOs delegate the deep fields (variables, services, assets, repos)
 * to the domain parsers in template.types.ts — those own the invariants
 * (reserved keys, path traversal, dedup) and their precise error messages.
 * The schema owns the outer shape, enums, and text normalization.
 */
const domainParsed = <T>(parse: (raw: unknown) => T) =>
  z
    .unknown()
    .optional()
    .transform((raw) => (raw === undefined ? undefined : parse(raw)));

export const updateTemplateSchema = z.object({
  slug: z
    .unknown()
    .optional()
    .transform((raw) => (raw === undefined ? undefined : normalizeTemplateSlug(raw))),
  name: z.string().trim().min(1, "name is required").max(200).optional(),
  description: patchText(2000),
  composeFile: z.string().optional(),
  variables: domainParsed(parseTemplateVariables),
  assets: domainParsed(parseTemplateAssets),
  repos: domainParsed(parseTemplateRepos),
  routingMode: z.enum(RoutingMode).optional(),
  routingBaseDomain: patchText(250),
  qaBrowserMode: z.enum(QaBrowserMode).optional(),
  agentInstructions: patchText(50_000),
  services: domainParsed(parseTemplateServices),
});
export type UpdateTemplateDto = z.infer<typeof updateTemplateSchema>;

export const createTemplateSchema = updateTemplateSchema.extend({
  slug: z.unknown().transform(normalizeTemplateSlug),
  name: z.string({ error: "name is required" }).trim().min(1, "name is required").max(200),
});
export type CreateTemplateDto = z.infer<typeof createTemplateSchema>;

/**
 * Template-assist chat turn. The editor state rides along on every request
 * (nothing persists server-side); its deep fields are the assistant's problem
 * — the schema pins the outer contract the streaming loop depends on.
 */
const assistMessage = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().max(200_000),
});

export const assistRequestSchema = z.object({
  messages: z.array(assistMessage).min(1).max(200),
  templateState: z.object({
    slug: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    composeFile: z.string(),
    variables: z.array(z.record(z.string(), z.unknown())),
    assets: z.array(z.object({ path: z.string(), content: z.string(), isTemplate: z.boolean() })),
    services: z.array(z.record(z.string(), z.unknown())),
    routingMode: z.enum(RoutingMode),
    routingBaseDomain: z.string(),
    agentInstructions: z.string(),
  }),
});
export type AssistRequestDto = z.infer<typeof assistRequestSchema>;
