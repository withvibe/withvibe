import { NextRequest } from "next/server";
import { proxyToApi } from "@/lib/proxy-to-api";

export async function PATCH(
  request: NextRequest,
  ctx: RouteContext<"/api/workspaces/[id]/agents/[agentId]/skills/[skillId]">
) {
  const { id, agentId, skillId } = await ctx.params;
  return proxyToApi(request, `/workspaces/${id}/agents/${agentId}/skills/${skillId}`);
}

export async function DELETE(
  request: NextRequest,
  ctx: RouteContext<"/api/workspaces/[id]/agents/[agentId]/skills/[skillId]">
) {
  const { id, agentId, skillId } = await ctx.params;
  return proxyToApi(request, `/workspaces/${id}/agents/${agentId}/skills/${skillId}`);
}
