import { z } from "zod";

const MAX_NAME_LEN = 128;
const MAX_VALUE_LEN = 64 * 1024;

/** UPPER_SNAKE_CASE starting with a letter — matches the env-var convention. */
const secretName = z
  .string({ error: "Secret name is required" })
  .trim()
  .min(1, "Secret name is required")
  .max(MAX_NAME_LEN, `Secret name too long (max ${MAX_NAME_LEN})`)
  .regex(/^[A-Z][A-Z0-9_]*$/, "Secret name must be UPPER_SNAKE_CASE starting with a letter");

const secretValue = z
  .string({ error: "Secret value must be a string" })
  .max(MAX_VALUE_LEN, `Secret value too long (max ${MAX_VALUE_LEN} chars)`);

export const upsertSecretSchema = z.object({ name: secretName, value: secretValue });
export type UpsertSecretDto = z.infer<typeof upsertSecretSchema>;

export const updateSecretSchema = z.object({ value: secretValue });
export type UpdateSecretDto = z.infer<typeof updateSecretSchema>;

/** Route param — same rules as creation so lookups can never bypass them. */
export const secretNameSchema = secretName;
