import { NextRequest } from "next/server";
import { proxyToApi } from "@/lib/proxy-to-api";

/** Change a member's role. Without this the Team screen's role control 404s. */
export async function PATCH(
  request: NextRequest,
  ctx: RouteContext<"/api/workspaces/[id]/members/[memberId]">
) {
  const { id, memberId } = await ctx.params;
  return proxyToApi(request, `/workspaces/${id}/members/${memberId}`);
}

/** Remove a member from the workspace. Admin-only; enforced by the api. */
export async function DELETE(
  request: NextRequest,
  ctx: RouteContext<"/api/workspaces/[id]/members/[memberId]">
) {
  const { id, memberId } = await ctx.params;
  return proxyToApi(request, `/workspaces/${id}/members/${memberId}`);
}
