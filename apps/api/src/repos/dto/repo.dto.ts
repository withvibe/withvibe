import { z } from "zod";
import { patchText } from "../../common/zod-fields";

/**
 * Repo addition. URL shape (GitHub https) is enforced in the service, which
 * owns canonicalization — the schema only guarantees a non-empty string.
 */
export const addRepoSchema = z.object({
  url: z.string({ error: "URL is required" }).trim().min(1, "URL is required").max(500),
  branch: patchText(250),
});
export type AddRepoDto = z.infer<typeof addRepoSchema>;

export const updateRepoSchema = z.object({
  defaultForNewEnvs: z.boolean().optional(),
});
export type UpdateRepoDto = z.infer<typeof updateRepoSchema>;
