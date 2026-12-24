import { NextRequest } from "next/server";
import { proxyToApi } from "@/lib/proxy-to-api";

export async function POST(
  request: NextRequest,
  ctx: RouteContext<"/api/workspaces/[id]/agents/[agentId]/skills">
) {
  const { id, agentId } = await ctx.params;
  return proxyToApi(request, `/workspaces/${id}/agents/${agentId}/skills`);
}
