import { z } from "zod";
import { ComputeTarget } from "@withvibe/db";

/** The spec structure and its errors belong to EnvSpecService.parseAndCompile. */
export const previewSpecSchema = z.object({
  spec: z.unknown(),
  computeTarget: z.enum(ComputeTarget).default(ComputeTarget.local),
});
export type PreviewSpecDto = z.infer<typeof previewSpecSchema>;
