import { NextRequest } from "next/server";
import { proxyToApi } from "@/lib/proxy-to-api";

export async function DELETE(
  request: NextRequest,
  ctx: RouteContext<"/api/workspaces/[id]/workflows/[workflowId]">
) {
  const { id, workflowId } = await ctx.params;
  return proxyToApi(request, `/workspaces/${id}/workflows/${workflowId}`);
}
