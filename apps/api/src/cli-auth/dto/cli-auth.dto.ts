import { z } from "zod";

/** Device label shown in the sessions list; over-long labels truncate rather than fail. */
export const initiateCliAuthSchema = z.object({
  label: z
    .string()
    .nullable()
    .transform((raw) => {
      const trimmed = typeof raw === "string" ? raw.trim().slice(0, 200) : "";
      return trimmed || null;
    })
    .optional(),
});
export type InitiateCliAuthDto = z.infer<typeof initiateCliAuthSchema>;

export const confirmCliAuthSchema = z.object({
  code: z.string({ error: "code required" }).trim().min(1, "code required").max(100),
});
export type ConfirmCliAuthDto = z.infer<typeof confirmCliAuthSchema>;
