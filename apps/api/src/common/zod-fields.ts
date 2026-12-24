import { z } from "zod";

/**
 * Shared zod field shapes for PATCH-style endpoints.
 *
 * `patchText()`: undefined = leave the column untouched, null/blank = clear it,
 * non-blank string = set it (trimmed). This is the house convention for every
 * optional text/token field, so services never re-implement trim-or-null.
 */
export function patchText(maxLen?: number) {
  const text = maxLen === undefined ? z.string() : z.string().max(maxLen, `Too long (max ${maxLen})`);
  return text
    .nullable()
    .transform((value) => (typeof value === "string" && value.trim() ? value.trim() : null))
    .optional();
}
