import { RoutingMode } from "@withvibe/db";
import { defaultRoutingBaseDomain } from "../../common/routing-base-domain";

/** A template auto-seeded into new workspaces when its repo is a demo repo. */
export type DemoTemplateSpec = {
  matchRepoUrl: string;
  slug: string;
  name: string;
  description: string;
  composeFile: string;
  routingMode: RoutingMode;
  routingBaseDomain: string | null;
  services: Array<{
    name: string;
    role?: string;
    userFacing?: boolean;
    description?: string;
  }>;
};

// Dev-style compose: the aquarium runs the Next.js dev server with the repo
// source bind-mounted, so the Orchestrator agent's code edits hot-reload in the
// running container (HMR ~seconds) instead of needing a full image rebuild +
// container restart. Deps install once into a named volume (persists across
// restarts; ~2 min on a fresh env, then cached). better-sqlite3 installs from a
// prebuilt binary, so no compiler is needed at runtime. Verified end-to-end
// (boot, /api/state sqlite route, and a live HMR edit) before shipping.
const VIBE_AQUARIUM_COMPOSE = `services:
  aquarium:
    image: node:20
    working_dir: /app
    command: sh -c "npm install --include=dev && npm run dev -- -H 0.0.0.0 -p 3000"
    ports:
      - "3000:3000"
    environment:
      NODE_ENV: development
      DB_PATH: /app/data/aquarium.db
      NEXT_TELEMETRY_DISABLED: "1"
      # File-watch across the Docker bind mount (robust on macOS/overlay hosts).
      WATCHPACK_POLLING: "true"
    volumes:
      # Bind the cloned repo source so edits are visible to the dev server.
      - ./vibe-aquarium:/app
      # Anonymous-style named volume keeps the container's installed deps from
      # being shadowed by the bind mount, and persists them across restarts.
      - aquarium-node-modules:/app/node_modules
      - aquarium-data:/app/data
    # HTTP readiness probe (Docker runs it inside the container). The container
    # is "running" the moment it starts, but the dev server isn't reachable
    # until npm install + the first compile finish (~1-2 min on a fresh env).
    # This flips the container to (healthy) only once :3000 actually answers, so
    # the UI can show "Service starting…" instead of a blank/erroring preview.
    # node is always present in node:20; exec form avoids shell-quoting.
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - "fetch('http://localhost:3000').then(()=>process.exit(0)).catch(()=>process.exit(1))"
      interval: 5s
      timeout: 8s
      retries: 60
      start_period: 30s
    restart: unless-stopped
    # Demo hardening (defense-in-depth). The web terminal / VS Code tunnel give
    # an in-container shell to anonymous public visitors; this container has no
    # docker.sock / host mount / privilege (compose-security enforces that), so
    # it can't reach the host — these limits cap blast radius and abuse (DoS /
    # mining) on top of that. All allowed by compose-security (cap_add and
    # no-new-privileges:false would be rejected; these are not). Memory is a bit
    # higher than the prod build needed because the dev server compiles on the
    # fly (three.js is heavy).
    security_opt:
      - "no-new-privileges:true"
    cap_drop:
      - ALL
    pids_limit: 512
    mem_limit: 1024m
    cpus: 1.5

volumes:
  aquarium-node-modules:
  aquarium-data:
`;

export const DEMO_TEMPLATE_SPECS: DemoTemplateSpec[] = [
  {
    matchRepoUrl: "https://github.com/withvibe/vibe-aquarium.git",
    slug: "vibe-aquarium",
    name: "vibe-aquarium",
    description: "vibe-aquarium",
    composeFile: VIBE_AQUARIUM_COMPOSE,
    routingMode: RoutingMode.subdomain,
    routingBaseDomain: defaultRoutingBaseDomain(),
    services: [],
  },
];

export function canonicalizeRepoUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  return trimmed.endsWith(".git") ? trimmed : `${trimmed}.git`;
}

export function specForRepoUrl(url: string): DemoTemplateSpec | null {
  const canonical = canonicalizeRepoUrl(url);
  return DEMO_TEMPLATE_SPECS.find((spec) => spec.matchRepoUrl === canonical) ?? null;
}
