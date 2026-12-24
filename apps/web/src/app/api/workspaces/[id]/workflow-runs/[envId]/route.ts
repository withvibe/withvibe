import { NextRequest } from "next/server";
import { proxyToApi } from "@/lib/proxy-to-api";

export async function GET(
  request: NextRequest,
  ctx: RouteContext<"/api/workspaces/[id]/workflow-runs/[envId]">
) {
  const { id, envId } = await ctx.params;
  return proxyToApi(request, `/workspaces/${id}/workflow-runs/${envId}`);
}
