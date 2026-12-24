import { NextRequest } from "next/server";
import { proxyToApi } from "@/lib/proxy-to-api";

export async function GET(
  request: NextRequest,
  ctx: RouteContext<"/api/workspaces/[id]/workflows">
) {
  const { id } = await ctx.params;
  return proxyToApi(request, `/workspaces/${id}/workflows`);
}

export async function POST(
  request: NextRequest,
  ctx: RouteContext<"/api/workspaces/[id]/workflows">
) {
  const { id } = await ctx.params;
  return proxyToApi(request, `/workspaces/${id}/workflows`);
}
