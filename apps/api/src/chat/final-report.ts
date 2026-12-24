import type { PrismaService } from "../prisma/prisma.service";

/**
 * The closing report of a turn, without the running commentary.
 *
 * A session's assistant message holds every text block the model emitted —
 * including the "let me check the other repos" lines it writes between tool
 * calls. For a chat that is correct: you watched it happen. For a report
 * handed to another agent or pasted into a summary it is not; observed in
 * production, a workflow step's report opened with "I'll scope the diff
 * across all four repos before reading any source."
 *
 * So the report is the text after the LAST tool call — what the model wrote
 * once it had stopped working and started concluding. Falls back to the full
 * content when there are no tool calls (nothing to trim) or no segments
 * (older messages predate them).
 */
export async function finalReportFor(prisma: PrismaService, sessionId: string): Promise<string | null> {
  const message = await prisma.client.message.findFirst({
    where: { sessionId, role: "assistant" },
    orderBy: { createdAt: "desc" },
    select: { content: true, metadata: true },
  });
  if (!message) return null;

  const full = message.content?.trim() ?? "";
  const segments = (message.metadata as { segments?: unknown } | null)?.segments;
  if (!Array.isArray(segments)) return full || null;

  let lastToolIndex = -1;
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i] as { type?: string } | null;
    if (seg?.type === "tool_use") {
      lastToolIndex = i;
      break;
    }
  }
  if (lastToolIndex === -1) return full || null;

  const closing = segments
    .slice(lastToolIndex + 1)
    .filter((s): s is { type: "text"; text: string } => {
      const seg = s as { type?: string; text?: unknown } | null;
      return seg?.type === "text" && typeof seg.text === "string";
    })
    .map((s) => s.text)
    .join("")
    .trim();

  // A turn can end on a tool call with nothing after it — a step that did its
  // last action and stopped. Better the whole transcript than an empty report.
  return closing || full || null;
}
