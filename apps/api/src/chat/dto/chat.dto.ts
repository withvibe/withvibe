import { z } from "zod";
import { CHAT_MODES } from "../chat-mode";
import { patchText } from "../../common/zod-fields";

export const createSessionSchema = z.object({
  title: patchText(300),
  agentId: patchText(100),
});
export type CreateSessionDto = z.infer<typeof createSessionSchema>;

export const renameSessionSchema = z.object({
  title: patchText(300),
});
export type RenameSessionDto = z.infer<typeof renameSessionSchema>;

/** Switch a session's mode. Sticky until changed, or until a plan is approved. */
export const setModeSchema = z.object({ mode: z.enum(CHAT_MODES) });
export type SetModeDto = z.infer<typeof setModeSchema>;

/**
 * Multipart form fields of POST /messages (files arrive via multer).
 * `content` stays verbatim here; the service trims and enforces
 * "text or at least one attachment".
 */
export const postMessageSchema = z.object({
  content: z
    .string()
    .max(1024 * 1024)
    .optional(),
  sessionId: z.string().max(100).optional(),
});
export type PostMessageDto = z.infer<typeof postMessageSchema>;

export const interruptSchema = z.object({
  sessionId: z.string({ error: "sessionId is required" }).min(1, "sessionId is required").max(100),
});
export type InterruptDto = z.infer<typeof interruptSchema>;

export const answerInboxSchema = z.object({
  answer: z.string().max(100_000).default(""),
});
export type AnswerInboxDto = z.infer<typeof answerInboxSchema>;

/** Answers map one question label to the chosen option; annotations are free-form per-question extras. */
export const answerQuestionSchema = z.object({
  answers: z.record(z.string(), z.string(), {
    error: "answers must be an object mapping each question to the chosen option",
  }),
  annotations: z.unknown().optional(),
});
export type AnswerQuestionDto = z.infer<typeof answerQuestionSchema>;
