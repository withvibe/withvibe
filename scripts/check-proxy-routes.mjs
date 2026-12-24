import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

// Every NestJS endpoint the browser calls needs a matching route handler
// under apps/web/src/app/api — the web app forwards /api/* one handler at a
// time, there is no catch-all. An endpoint without its twin is invisible
// from the browser: the API logs nothing and Traefik answers 404, which
// reads as a broken button rather than a missing proxy. That cost an hour
// on plan-mode and again on agent skills, so it is checked now.
//
//   node scripts/check-proxy-routes.mjs

const API = "apps/api/src";
const WEB = "apps/web/src/app/api";
// Served straight by Traefik, never through Next (see the compose labels).
// Paths that legitimately have no handler:
//   - routed by Traefik straight to the API (see the compose labels)
//   - covered by a next.config rewrite
//   - server-to-server, never called from a browser
const DIRECT = [
  "terminal/", "qa-browser/", "code-server/", "db-viewer/", "mcp/", "fargate/",
  "git-proxy/", "plugins/view/",
  "auth/", "cli-auth/",
  "internal/", "health", "bench",
  "cloud/billing/stripe-test/webhook",
  // Wildcard param — the twin is a Next catch-all ([...assetPath]), which
  // this path-shape comparison cannot express.
  "workspaces/:workspaceId/envs/:envId/assets/:assetPath",
  // Managed compute is not reachable: the driver refuses to start it, so
  // nothing in the UI calls this.
  "workspaces/:workspaceId/compute/managed/verify",
];

function walk(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const routes = [];
for (const file of walk(API).filter((f) => f.endsWith(".controller.ts"))) {
  const src = readFileSync(file, "utf8");
  for (const m of src.matchAll(/@Controller\(\s*["'`]([^"'`]*)["'`]\s*\)([\s\S]*?)(?=@Controller\(|$)/g)) {
    const base = m[1];
    for (const r of m[2].matchAll(/@(Get|Post|Patch|Put|Delete)\(\s*(?:["'`]([^"'`]*)["'`])?\s*\)/g)) {
      const sub = r[2] ?? "";
      const full = [base, sub].filter(Boolean).join("/");
      routes.push({ method: r[1].toUpperCase(), path: full, file });
    }
  }
}

const missing = [];
for (const r of routes) {
  if (DIRECT.some((d) => r.path.startsWith(d))) continue;
  // :param -> [param]; Next route folders use brackets.
  const segs = r.path.split("/").filter(Boolean).map((s) => (s.startsWith(":") ? `[${s.slice(1)}]` : s));
  // The proxy tree names the workspace param `id`, the API names it `workspaceId`.
  const tryPaths = [segs, segs.map((s) => (s === "[workspaceId]" ? "[id]" : s))];
  const found = tryPaths.some((p) => {
    const dir = join(WEB, ...p);
    if (!existsSync(join(dir, "route.ts"))) return false;
    return readFileSync(join(dir, "route.ts"), "utf8").includes(`export async function ${r.method}`);
  });
  if (!found) missing.push(r);
}

if (missing.length === 0) {
  console.log(`OK — all ${routes.length} API routes have a proxy twin.`);
} else {
  console.log(`MISSING ${missing.length} of ${routes.length}:\n`);
  for (const m of missing) console.log(`  ${m.method.padEnd(6)} /${m.path}`);
}
