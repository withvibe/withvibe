/**
 * How a chat session works. One value, not a flag per mode: two booleans can
 * disagree with each other, and a session is only ever in one of these.
 *
 * Each is enforced at the tool layer, never by asking the model nicely —
 * "research first, change nothing" is the kind of rule a model follows right
 * up until it feels confident, at which point the edit has already happened.
 *
 * - `build` — do the work. Everything available.
 * - `plan`  — research and propose; nothing changes until the plan is
 *             approved. The SDK's `permissionMode: "plan"` plus a deny list.
 * - `docs`  — write documents and nothing else. Source files, commands and
 *             containers are off limits; the deliverables folder is not.
 */
export const CHAT_MODES = ["build", "plan", "docs"] as const;

export type ChatMode = (typeof CHAT_MODES)[number];

export function isChatMode(value: unknown): value is ChatMode {
  return typeof value === "string" && (CHAT_MODES as readonly string[]).includes(value);
}

/** Anything unrecognized falls back to `build` — a stored value from an older
 * release should not leave a session unable to do anything. */
export function parseChatMode(value: unknown): ChatMode {
  return isChatMode(value) ? value : "build";
}
