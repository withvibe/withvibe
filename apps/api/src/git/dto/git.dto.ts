import { z } from "zod";

/** Commit message is allowed to be empty — the service generates one when blank. */
export const commitSchema = z.object({
  message: z.string().max(10_000).default(""),
  paths: z.array(z.string().min(1).max(1_000)).max(1_000).optional(),
});
export type CommitDto = z.infer<typeof commitSchema>;

export const commitAllSchema = z.object({
  message: z.string().max(10_000).default(""),
});
export type CommitAllDto = z.infer<typeof commitAllSchema>;

export const createPullRequestSchema = z.object({
  title: z.string().max(300).optional(),
  body: z.string().max(50_000).optional(),
});
export type CreatePullRequestDto = z.infer<typeof createPullRequestSchema>;

/** How to reconcile local changes before pulling. */
export const PullMode = { AutoStash: "auto-stash", Discard: "discard" } as const;
export type PullMode = (typeof PullMode)[keyof typeof PullMode];

export const pullSchema = z.object({
  mode: z.enum([PullMode.AutoStash, PullMode.Discard]).optional(),
  confirmDiscard: z.boolean().optional(),
});
export type PullDto = z.infer<typeof pullSchema>;

export const recoverSchema = z.object({
  backupRef: z.string().max(500).default(""),
});
export type RecoverDto = z.infer<typeof recoverSchema>;
