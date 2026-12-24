import { z } from "zod";
import { MAX_BIO_LENGTH, MAX_FREE_TEXT_LENGTH, MAX_POSITIONS } from "@withvibe/db";
import { patchText } from "../../common/zod-fields";

/** Multi-select of role/position tags: trimmed, deduped, capped. */
const positions = z
  .array(z.string().trim().min(1).max(MAX_FREE_TEXT_LENGTH))
  .transform((values) => [...new Set(values)].slice(0, MAX_POSITIONS))
  .optional();

export const updateAccountSchema = z.object({
  name: patchText(MAX_FREE_TEXT_LENGTH),
  positions,
  bio: patchText(MAX_BIO_LENGTH),
  // null = clear; a string must name a workspace the user is a member of
  // (enforced in the service — it needs the DB).
  defaultWorkspaceId: z.string().nullable().optional(),
  anthropicApiKey: patchText(),
  githubToken: patchText(),
});
export type UpdateAccountDto = z.infer<typeof updateAccountSchema>;
