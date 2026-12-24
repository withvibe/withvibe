import { NextRequest } from "next/server";
import { proxyToApi } from "@/lib/proxy-to-api";

/**
 * The web app forwards `/api/*` to NestJS one route handler at a time — there
 * is no catch-all rewrite — so a new API endpoint is invisible from the
 * browser until its twin exists here. Without this file the request never
 * left Next: the API logged nothing and Traefik answered 404, which read as
 * a broken button rather than a missing proxy.
 */
export async function PATCH(
  request: NextRequest,
  ctx: RouteContext<"/api/workspaces/[id]/envs/[envId]/sessions/[sessionId]/mode">
) {
  const { id, envId, sessionId } = await ctx.params;
  return proxyToApi(
    request,
    `/workspaces/${id}/envs/${envId}/sessions/${sessionId}/mode`
  );
}
