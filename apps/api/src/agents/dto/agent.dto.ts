import { z } from "zod";

export const TOOL_TOGGLE_KEYS = ["bash", "read", "edit", "write", "webFetch", "webSearch", "grep", "glob"] as const;
export type ToolToggleKey = (typeof TOOL_TOGGLE_KEYS)[number];
export type ToolToggles = Partial<Record<ToolToggleKey, boolean>>;

/**
 * Per-agent tool switches. Unknown keys are stripped; an object that ends up
 * empty collapses to null, which the service stores as DbNull ("no overrides").
 */
const toolToggles = z
  .object({
    bash: z.boolean().optional(),
    read: z.boolean().optional(),
    edit: z.boolean().optional(),
    write: z.boolean().optional(),
    webFetch: z.boolean().optional(),
    webSearch: z.boolean().optional(),
    grep: z.boolean().optional(),
    glob: z.boolean().optional(),
  })
  .nullable()
  .transform((toggles): ToolToggles | null => {
    if (!toggles) return null;
    const set = Object.fromEntries(Object.entries(toggles).filter(([, value]) => value !== undefined));
    return Object.keys(set).length ? set : null;
  })
  .optional();

const agentName = z.string().trim().min(2, "Name must be at least 2 characters").max(120);
const agentDescription = z.string().trim().min(2, "Description is required").max(2000);
const systemPrompt = z
  .string()
  .max(100_000)
  .refine((text) => text.trim().length >= 10, "System prompt must be at least 10 characters");

export const createAgentSchema = z.object({
  name: agentName,
  description: agentDescription,
  systemPrompt,
  greetingTemplate: z.string().max(10_000).optional(),
  toolToggles,
});
export type CreateAgentDto = z.infer<typeof createAgentSchema>;

export const updateAgentSchema = z.object({
  name: agentName.optional(),
  description: agentDescription.optional(),
  systemPrompt: systemPrompt.optional(),
  greetingTemplate: z.string().max(10_000).optional(),
  toolToggles,
  pinned: z.boolean().optional(),
  position: z.number().int().optional(),
});
export type UpdateAgentDto = z.infer<typeof updateAgentSchema>;

// --- skills ---------------------------------------------------------------
// A skill's `description` is load-bearing: Claude reads it to decide whether
// the skill is relevant to what was asked, so it has to say *when* to apply —
// hence a real minimum length rather than a token one.
const skillName = z.string().trim().min(2, "Name must be at least 2 characters").max(120);
const skillDescription = z
  .string()
  .trim()
  .min(10, "Describe when this should be applied — the agent uses it to decide relevance")
  .max(2000);
const skillContent = z
  .string()
  .max(100_000)
  .refine((text) => text.trim().length >= 10, "Instructions must be at least 10 characters");

export const createSkillSchema = z.object({
  name: skillName,
  description: skillDescription,
  content: skillContent,
  /** Scope: omit for workspace-wide, pass an env id to confine it to one env. */
  envId: z.string().optional().nullable(),
});
export type CreateSkillDto = z.infer<typeof createSkillSchema>;

export const updateSkillSchema = z.object({
  name: skillName.optional(),
  description: skillDescription.optional(),
  content: skillContent.optional(),
  enabled: z.boolean().optional(),
});
export type UpdateSkillDto = z.infer<typeof updateSkillSchema>;

export const setAgentDisabledSchema = z.object({ disabled: z.boolean() });
export type SetAgentDisabledDto = z.infer<typeof setAgentDisabledSchema>;
