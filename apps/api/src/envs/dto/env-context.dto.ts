import { z } from "zod";

/** Paths are relative to extracontext/; deep normalization happens in the service. */
const contextPath = z.string({ error: "path is required" }).trim().min(1, "path is required").max(1_000);

export const renameEntrySchema = z.object({
  fromPath: contextPath,
  toPath: contextPath,
});
export type RenameEntryDto = z.infer<typeof renameEntrySchema>;

export const createFolderSchema = z.object({ path: contextPath });
export type CreateFolderDto = z.infer<typeof createFolderSchema>;

export const writeFileSchema = z.object({
  path: contextPath,
  content: z
    .string()
    .max(10 * 1024 * 1024)
    .default(""),
});
export type WriteFileDto = z.infer<typeof writeFileSchema>;
