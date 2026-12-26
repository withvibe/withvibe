# WithVibe

**The open-source AI workspace where your whole product team ships to your codebase.**

Product, design, QA, support, and engineering build together in isolated sandboxes with shared AI agents. Automated review, security, and QA gates check every pull request before engineering merges. Self-host with Docker Compose; optionally run environments on AWS Fargate.

🌐 **[withvibe.dev](https://withvibe.dev)** &nbsp;·&nbsp;
📖 **[Docs / quickstart](https://withvibe.dev/docs)** &nbsp;·&nbsp;
💬 **[Discord](https://discord.gg/sByykg4nHa)** &nbsp;·&nbsp;
📦 **[CLI on npm](https://www.npmjs.com/package/withvibe)** &nbsp;·&nbsp;
✉️ **[Contact](https://withvibe.dev/contact)**

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![CLI: Apache 2.0](https://img.shields.io/badge/CLI-Apache%202.0-blue.svg)](https://github.com/withvibe/withvibe-cli)
[![Node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen.svg)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-%E2%89%A59-orange.svg)](https://pnpm.io)
[![Website](https://img.shields.io/badge/website-withvibe.dev-7c3aed.svg)](https://withvibe.dev)
[![Discord](https://img.shields.io/badge/discord-join-5865F2.svg)](https://discord.gg/sByykg4nHa)

![WithVibe: ask the AI for a change and watch the live preview update](assets/hero-live-preview.gif)

## Try it in 30 seconds

```bash
npm install -g withvibe       # Node 20+, Docker 24+ required
withvibe doctor               # sanity-check your machine
withvibe init --yes           # install the stack and start it
```

When `init` finishes, it prints a local URL. Open it, sign in, and add your Anthropic API key in Settings if it is not already set. Options and deeper install notes live in the [CLI README](https://github.com/withvibe/withvibe-cli) and the [quickstart](https://withvibe.dev/docs/quickstart).

The path this repo documents is Docker Compose on a laptop or a single host. Environments can also run on AWS Fargate when you configure that compute target in workspace settings.

## How it works

1. **Create a sandbox.** One click clones your real repository into an isolated environment with its own branch, services, and live preview.
2. **Build together.** Product, design, QA, support, and engineering share the same AI session and steer the agent inside that sandbox.
3. **Open a pull request.** Work stays on a branch. Request review when the change is ready.
4. **Gates run, engineering merges.** Security, code review, tests, and policy agents check the pull request. Engineering still merges.

Review workflows (the ordered agent steps that run before merge) live in workspace settings and are stored in Postgres. There is no `.withvibe/loop.yml` or `withvibe.gate.yml` on this release line.

```mermaid
flowchart TD
    A([Team member has an idea]) --> B[Spin up an isolated sandbox]
    B --> C[Build with shared AI agents]
    C --> D[Share the sandbox with the team]
    D --> E[Teammates join the same session and review]
    E --> F{Human approval?}
    F -->|Needs work| C
    F -->|Approved| G[Open a pull request]

    subgraph GATE [Automated review gates]
        direction LR
        H[Security review]
        I[Code review]
        J[QA / tests]
        K[Policy]
    end

    G --> H & I & J & K
    H & I & J & K --> L{All checks pass?}

    L -->|Flagged| C
    L -->|Clean pass| M([Engineering merges])

    classDef start fill:#1e90ff,stroke:#0a0a0a,color:#ffffff;
    classDef ship fill:#22c55e,stroke:#0a0a0a,color:#ffffff;
    classDef decision fill:#f59e0b,stroke:#0a0a0a,color:#0a0a0a;
    class A start;
    class M ship;
    class F,L decision;
```

![Automated agent gate: security, code review, QA, and policy checks before merge](assets/agent-gate.gif)

## What you get in one environment

Chat, the live preview, logs, git, and the agent tools sit in a single workspace screen. Anyone invited to the sandbox can join the same AI session without forking the stack or redeploying.

![The WithVibe workspace: AI chat, live code, and the running app preview together](assets/workspace.png)

## Why teams use it

**Against IDE-only coding agents** (Cursor, Claude Code, Codex, and similar). Those tools help one developer in an editor or terminal. WithVibe is the shared layer around that work: each teammate gets an isolated sandbox with a running preview and a shared agent, and changes land as pull requests on the repository you already ship.

**Against closed-source cloud workspaces.** Products in that category cover a similar team loop as hosted SaaS. WithVibe is open source under the AGPL-3.0. You can read the review gates, run the stack yourself, and keep code, prompts, and session history on infrastructure you control.

More context: [withvibe.dev](https://withvibe.dev) · [docs](https://withvibe.dev/docs) · [Discord](https://discord.gg/sByykg4nHa)

## FAQ

**What is WithVibe?**  
An open-source, self-hosted AI workspace where the whole product team builds in isolated sandboxes with shared AI agents. Automated review, security, and QA gates check every pull request before engineering merges.

**How do I self-host?**  
Install the CLI and run `withvibe init --yes`. That brings up the stack with Docker Compose. You can point environments at AWS Fargate from workspace settings when you want cloud compute instead of local containers.

**Where are review workflows defined?**  
In workspace settings (Postgres-backed). Admins compose sequences such as security scan → code review → QA. Agents and the environment Workflows panel can run them.

**Which models and git hosts does it use?**  
Claude today, with your Anthropic API key. Repositories clone from GitHub with a deployment or per-workspace token. See the [FAQ](https://withvibe.dev/docs/faq) for the current model list.

## Repository layout

This is the **server-stack monorepo** (pnpm). The CLI that installs and runs the stack lives in a [separate, Apache-2.0 repo](https://github.com/withvibe/withvibe-cli).

```
.
├── apps/
│   ├── web/        # Next.js 16 frontend + auth + REST proxy (@withvibe/web)
│   ├── api/        # NestJS backend, Docker orchestration, terminal WS (@withvibe/api)
│   └── qa-browser-extension/  # Chrome MV3 ext for the QA agent (@withvibe/qa-browser-extension)
├── packages/
│   └── db/         # Prisma schema + generated client (@withvibe/db)
├── docs/           # architecture and operator notes
├── scripts/        # release + GHCR publishing
└── LICENSE         # GNU AGPL-3.0
```

## Develop the codebase

> Just want to **run** WithVibe? Use the [withvibe CLI](https://github.com/withvibe/withvibe-cli) (see [Try it in 30 seconds](#try-it-in-30-seconds) above). This section is for contributors working on the server stack itself.

### Prerequisites

- **Node.js** ≥ 20
- **pnpm** ≥ 9
- **PostgreSQL** ≥ 14 (local or remote)
- **Docker** + **Docker Compose** (for environment containers)
- **`gh` CLI** (recommended; used by `withvibe env` for repo cloning)

### Local dev setup

```bash
# 1. Install
pnpm install

# 2. Configure environment
cp apps/web/.env.example apps/web/.env
cp apps/api/.env.example apps/api/.env
# Then edit both files. See the env reference below.

# 3. Generate Prisma client and apply schema
pnpm --filter @withvibe/db generate
pnpm --filter @withvibe/db db:push

# 4. (optional) Seed initial data
pnpm --filter @withvibe/db db:seed

# 5. Run web + API in parallel
pnpm dev
```

The web app boots at <http://localhost:3000>, the API at <http://localhost:4000/api>.

### Run individual apps

```bash
pnpm dev:web     # Next.js dev server
pnpm dev:api     # NestJS in watch mode
```

### Build / verify

```bash
pnpm build       # build every workspace package
pnpm typecheck   # tsc --noEmit across the workspace
pnpm lint        # eslint (web app)
```

## Environment variables

The web app is the **frontend only**. It never touches the database. All DB access, auth, and third-party credentials live in the NestJS API. The web server forwards the user's session cookie to NestJS over a same-origin path.

### `apps/web/.env`

| Var | Purpose |
| --- | --- |
| `API_BASE_URL` | URL the web server uses to reach NestJS (dev only; same-origin in prod) |

### `apps/api/.env`

| Var | Purpose |
| --- | --- |
| `API_PORT` | Port the NestJS server listens on (default `4000`) |
| `DATABASE_URL` | Postgres connection string |
| `INTERNAL_JWT_SECRET` | Signs user-session JWTs (cookie) and the legacy bridge JWT |
| `REPO_BASE_DIR` | Absolute path on disk where cloned repos live |
| `API_PUBLIC_URL` | Public URL of the API; used to build the Google OAuth callback |
| `WEB_PUBLIC_URL` | Public URL of the web app; where Google OAuth lands after login |
| `ANTHROPIC_API_KEY` | Workspace-level Anthropic fallback when no per-workspace key is set |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | OAuth (leave empty to disable Google login) |
| `COOKIE_SECURE` | `true` to mark the session cookie `Secure` (auto in production) |
| `COOKIE_DOMAIN` | Set when API + Web are on different subdomains |

## Related repositories

| Repo | License | What it is |
| --- | --- | --- |
| **[withvibe/withvibe](https://github.com/withvibe/withvibe)** (this repo) | AGPL-3.0 | The server stack: api, web, db, QA-browser extension |
| **[withvibe/withvibe-cli](https://github.com/withvibe/withvibe-cli)** | Apache 2.0 | The `withvibe` CLI: installs and manages the stack, runs envs locally |
| **[withvibe/withvibe-skills](https://github.com/withvibe/withvibe-skills)** | Apache 2.0 | Claude Code skills: first-time installer guide + plugin scaffolder |
| **[withvibe/withvibe-roadmap](https://github.com/withvibe/withvibe-roadmap)** | Apache 2.0 | Roadmap plugin: a per-env implementation board (Postgres-backed) with an MCP server the AI orchestrator drives |
| **[withvibe/withvibe-voter](https://github.com/withvibe/withvibe-voter)** | Apache 2.0 | Example plugin: turns any env into a team-voted workspace where the AI opens proposals the team votes on before they are built |
| **[withvibe/vibe-aquarium](https://github.com/withvibe/vibe-aquarium)** | Apache 2.0 | Demo app: a minimal 3D aquarium you reshape live by chatting with the running app |

## Links

- 🌐 **Website / product:** <https://withvibe.dev>
- 📖 **Documentation / quickstart:** <https://withvibe.dev/docs>
- 💬 **Discord:** <https://discord.gg/sByykg4nHa>
- 🏛️ **Architecture overview:** [docs/architecture.md](docs/architecture.md)
- 💬 **GitHub Discussions:** <https://github.com/withvibe/withvibe/discussions>
- ✉️ **Contact / commercial licensing:** <https://withvibe.dev/contact>

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). For security issues, see [SECURITY.md](SECURITY.md). Community standards: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

Source code in this repository is **open source** under the **GNU Affero General Public License v3.0** (AGPL-3.0). See [LICENSE](LICENSE) for the full text.

The install/manage CLI lives in [withvibe/withvibe-cli](https://github.com/withvibe/withvibe-cli) and is licensed under **Apache-2.0**.

### Plain-language summary

> This summary is **not** a substitute for the [LICENSE](LICENSE). It is only meant to make the common cases easy to understand.

✅ **Free to use, modify, and self-host**, including for **internal use inside your organization** (running it for your own team, customizing it, fixing bugs, contributing patches back).

✅ **Free to fork** and build on, under the same AGPL-3.0 terms.

⚠️ **If you offer a modified version to others over a network** (for example as a hosted service), the AGPL requires you to make your modified source available to its users under the same license.

### Commercial licensing

The hosted WithVibe offering is provided by us under a separate commercial license. If the AGPL does not fit your use case (embedding WithVibe in a proprietary offering, or running it as a service without the source-sharing obligation), reach out and we will work out a **commercial license agreement**: [withvibe.dev/contact](https://withvibe.dev/contact).

### Contributor License Agreement

External contributions require agreeing to our [CLA](CLA.md), which licenses your contribution to us broadly enough to keep dual licensing (open source + commercial) possible. The CLA check runs automatically on your first pull request.

---

Copyright © 2026 WithVibe · [withvibe.dev](https://withvibe.dev)
