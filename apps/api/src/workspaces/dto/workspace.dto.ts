import { z } from "zod";
import { ComputeTarget } from "@withvibe/db";
import { isModelChoice } from "../../chat/models";
import { patchText } from "../../common/zod-fields";

const MAX_NAME_LEN = 200;
const MAX_DESCRIPTION_LEN = 2000;
// Slack's own limit on channel names is 80 characters.
const MAX_CHANNEL_LEN = 80;

export const createWorkspaceSchema = z.object({
  name: z
    .string({ error: "Name is required" })
    .trim()
    .min(1, "Name is required")
    .max(MAX_NAME_LEN, `Name too long (max ${MAX_NAME_LEN})`),
  description: patchText(MAX_DESCRIPTION_LEN),
});
export type CreateWorkspaceDto = z.infer<typeof createWorkspaceSchema>;

/**
 * Workspace integrations PATCH. Token fields follow the patchText convention
 * (undefined = untouched, blank/null = disconnect). Enum-valued fields use the
 * shared source of truth — the Prisma enum / the chat model list — so an
 * unknown value is a 400 at the edge, not a silent no-op.
 */
export const updateIntegrationsSchema = z.object({
  anthropicApiKey: patchText(),
  githubToken: patchText(),
  slackBotToken: patchText(),
  slackAppToken: patchText(),
  slackEngineeringChannel: patchText(MAX_CHANNEL_LEN),
  allowDirectMerge: z.boolean().optional(),
  debugMode: z.boolean().optional(),
  defaultModel: z.string().refine(isModelChoice, "Unknown model").optional(),
  // Tri-state: true = force on, false = force off, null = inherit deployment.
  sandboxBypass: z.boolean().nullable().optional(),
  defaultComputeTarget: z.enum(ComputeTarget).optional(),
});
export type UpdateIntegrationsDto = z.infer<typeof updateIntegrationsSchema>;
