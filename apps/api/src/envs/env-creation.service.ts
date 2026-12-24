import { BadRequestException, ForbiddenException, Injectable, Inject, Optional } from "@nestjs/common";
import { FargateDestination, QaBrowserMode, RoutingMode, type ChatEngine, type ComputeTarget } from "@withvibe/db";
import { ContainerStatus } from "../compute/container-status";
import type { CreateEnvDto } from "./dto/env.dto";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { DemoModeService } from "../common/demo-mode.service";
import { SaasModeService } from "../common/saas-mode.service";
import { EnvSpecService } from "../env-spec/env-spec.service";
import { EnvCloneService } from "../env-clones/env-clone.service";
import { AgentSeedService } from "../agents/agent-seed.service";
import { EnvComputeService } from "../compute/env-compute.service";
import { MANAGED_FARGATE_ADMISSION, type ManagedFargateAdmission } from "../compute/fargate/managed-fargate-admission";
import { FargateConnectionResolverService } from "../compute/fargate/fargate-connection-resolver.service";
import { TemplateMaterializerService } from "../templates/template-materializer.service";
import { PortAllocatorService } from "../ports/port-allocator.service";
import { StorageService } from "../storage/storage.service";
import { defaultRoutingBaseDomain } from "../common/routing-base-domain";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { assertComposeOrBadRequest } from "./compose-guard";

type RepoBaseInput = { id: string; baseBranch: string | null };

type ParsedServiceSpec = ReturnType<EnvSpecService["parse"]>;
type CompiledServiceSpec = ReturnType<EnvSpecService["compile"]>;

type ResolvedTemplate = {
  slug: string;
  workspaceId: string;
  routingMode: RoutingMode;
  routingBaseDomain: string | null;
  qaBrowserMode: QaBrowserMode;
  composeFile: string;
  repos: { repoId: string; baseBranch: string | null }[];
};

/** The env row as returned by persistEnv — the shape downstream steps rely on. */
type CreatedEnv = {
  id: string;
  envRepos: {
    id: string;
    repo: {
      name: string;
      clone: { localPath: string; cloneStatus: string } | null;
    };
  }[];
};

/**
 * Env creation: resolves the compute target, validates the source
 * (template / compose / service spec), materializes, allocates ports, and
 * seeds agents. Everything after the POST /envs edge.
 */
@Injectable()
export class EnvCreationService {
  constructor(
    @InjectPinoLogger(EnvCreationService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService,
    private readonly demo: DemoModeService,
    private readonly saas: SaasModeService,
    private readonly envSpec: EnvSpecService,
    private readonly envClones: EnvCloneService,
    private readonly agentSeed: AgentSeedService,
    private readonly compute: EnvComputeService,
    private readonly templateMaterializer: TemplateMaterializerService,
    private readonly portAllocator: PortAllocatorService,
    private readonly storage: StorageService,
    private readonly fargateConnections: FargateConnectionResolverService,
    @Optional() @Inject(MANAGED_FARGATE_ADMISSION) private readonly managed?: ManagedFargateAdmission
  ) {}

  /**
   * Pick the compute target for a new env: explicit request wins, otherwise
   * the workspace default. Unknown strings are rejected rather than silently
   * falling back to `local` — a client asking for a target we don't know
   * about is a bug, and quietly provisioning somewhere else would hide it.
   */
  /**
   * Workspace default for new envs. In SAAS_MODE an unconfigured workspace
   * still carries the `local` column default, which would make every tenant's
   * first env fail the local-refusal below. Default them to the only target
   * they can actually use, so the error they see is the actionable
   * "connect an AWS account".
   */
  private async defaultComputeTarget(workspaceId: string): Promise<ComputeTarget> {
    const workspace = await this.prisma.client.workspace.findUnique({
      where: { id: workspaceId },
      select: { defaultComputeTarget: true },
    });
    const localAllowed = this.saas.localAllowedFor(workspaceId);
    const columnDefault: ComputeTarget = this.saas.enabled && !localAllowed ? "fargate" : "local";
    const target = workspace?.defaultComputeTarget ?? columnDefault;
    if (target === "local" && !localAllowed) return "fargate";
    return target;
  }

  private async resolveComputeTarget(
    workspaceId: string,
    requested: ComputeTarget | undefined,
    destination: FargateDestination = FargateDestination.byoc
  ): Promise<ComputeTarget> {
    const target = requested ?? (await this.defaultComputeTarget(workspaceId));
    if (target === "local" && !this.saas.localAllowedFor(workspaceId)) {
      // SAAS_MODE: a tenant's Compose file would run on the platform's own
      // Docker host, next to every other tenant's clones and the platform's
      // secrets. Refuse at creation rather than trying to sandbox it after
      // the fact — see SaasModeService.
      throw new BadRequestException(
        `This deployment only runs environments in your own AWS account. ` +
          `Connect one in Settings → AWS compute, then create the environment with "fargate".`
      );
    }
    if (destination === FargateDestination.managed && target !== "fargate") {
      throw new BadRequestException("Managed destination requires Fargate compute");
    }
    if (target === "fargate" && destination === FargateDestination.byoc) {
      // Fargate needs a verified client-AWS-account connection: envs deploy
      // into the CLIENT's cloud (SaaS model), and without a connection there
      // is nowhere to deploy. Refused here rather than at start time so no
      // half-configured env is left behind.
      const conn = await this.prisma.client.awsComputeConnection.findUnique({
        where: { workspaceId },
        select: { status: true },
      });
      if (conn?.status !== "ok") {
        throw new BadRequestException(
          `Compute target "fargate" needs a verified AWS compute connection. ` +
            `Connect a client AWS account in Settings → AWS compute, or create this env with "local".`
        );
      }
    }
    return target;
  }

  async create(userId: string, workspaceId: string, dto: CreateEnvDto) {
    await this.access.member(userId, workspaceId);

    const { destination, managedSizeId } = await this.validateManagedDestination(workspaceId, dto);

    const title = dto.title;
    const description = dto.description ?? null;

    const { userComposeFile, userServiceSpec, templateId } = this.parseExclusiveSource(dto);

    await this.enforceDemoCreationPolicy(workspaceId, userComposeFile, templateId);

    if (userComposeFile) assertComposeOrBadRequest(userComposeFile);
    const templateVars = dto.templateVars ?? {};

    const template = await this.resolveTemplate(workspaceId, templateId);

    const qaBrowserMode = this.resolveQaBrowserMode(template, dto);

    // Compute target: where this env's containers will run. Unlike routing
    // and QA-browser mode this is NOT a template property — the same template
    // can be materialized locally or on Fargate — so the client picks, and
    // the workspace default fills in when it doesn't.
    const computeTarget = await this.resolveComputeTarget(workspaceId, dto.computeTarget, destination);

    const { routingMode, routingBaseDomain } = this.resolveRouting(template, dto, computeTarget);

    const repos = await this.resolveRepos(workspaceId, template, dto);

    const compiledSpec = this.compileServiceSpec(userServiceSpec, computeTarget);

    this.logCreationIntent({ title, workspaceId, userId, repos, userServiceSpec, compiledSpec });

    const env = await this.persistEnv({
      workspaceId,
      userId,
      title,
      description,
      userComposeFile,
      userServiceSpec,
      compiledSpec,
      templateId,
      templateVars,
      routingMode,
      routingBaseDomain,
      qaBrowserMode,
      computeTarget,
      destination,
      managedSizeId,
      repos,
    });

    await this.seedBuiltInAgentSessions(env, { userId, workspaceId, title, description, userComposeFile, templateId });

    await this.seedOrchestratorSession(env.id, userId, title);

    await this.materializeEnvSources({ workspaceId, env, userComposeFile, templateId, template, templateVars });

    this.logger.info(`Env created: ${env.id} ("${title}")`);

    this.scheduleProvisioning(env);

    return { id: env.id };
  }

  /**
   * Managed-destination gate: a managed env needs an approved size and a
   * configured operator; a BYOC env must not carry a managed size at all.
   */
  private async validateManagedDestination(
    workspaceId: string,
    dto: CreateEnvDto
  ): Promise<{ destination: FargateDestination; managedSizeId: string | null }> {
    const destination = dto.fargateDestination;
    const managedSizeId = dto.managedSizeId ?? null;
    if (destination === FargateDestination.managed) {
      if (!this.managed || !managedSizeId)
        throw new BadRequestException("Managed execution requires an approved size and operator configuration");
      await this.managed.validateCreate(workspaceId, managedSizeId);
    } else if (dto.managedSizeId !== undefined)
      throw new BadRequestException("A managed size cannot be selected for BYOC");
    return { destination, managedSizeId };
  }

  /**
   * The env's source is exactly one of: a template, a custom compose file, or
   * an authored service spec. Parses the spec and rejects ambiguous requests.
   */
  private parseExclusiveSource(dto: CreateEnvDto): {
    userComposeFile: string | null;
    userServiceSpec: ParsedServiceSpec | null;
    templateId: string | null;
  } {
    const userComposeFile = dto.composeFile;

    // An authored service spec. Compiled into composeFile below, once the
    // compute target is resolved — the compilation depends on it.
    const userServiceSpec = dto.serviceSpec == null ? null : this.envSpec.parse(dto.serviceSpec);

    const templateId = dto.templateId ?? null;
    const sources = [templateId, userComposeFile, userServiceSpec].filter((s) => s !== null).length;
    if (sources > 1) {
      throw new BadRequestException("Provide exactly one of: a template, a custom compose file, or a service spec");
    }
    return { userComposeFile, userServiceSpec, templateId };
  }

  /**
   * Demo mode: the ONLY env a visitor may create is one from the
   * vibe-aquarium template, and at most one per workspace. Custom compose
   * files and any other template are rejected here (server-side boundary —
   * the UI gate in Phase 5 is cosmetic). The slug check is enforced in
   * resolveTemplate once the template is resolved.
   */
  private async enforceDemoCreationPolicy(
    workspaceId: string,
    userComposeFile: string | null,
    templateId: string | null
  ): Promise<void> {
    if (!this.demo.enabled) return;
    if (userComposeFile) {
      throw new ForbiddenException("Custom environments are disabled in demo mode");
    }
    if (!templateId) {
      throw new ForbiddenException("Only the vibe-aquarium demo environment can be created in demo mode");
    }
    const liveCount = await this.prisma.client.env.count({
      where: { workspaceId, deletedAt: null },
    });
    if (liveCount >= 1) {
      throw new ForbiddenException("This demo workspace already has its environment");
    }
  }

  /**
   * Fetch and validate the requested template: it must exist in this
   * workspace, pass the demo-mode slug gate, and — when it ships no
   * composeFile of its own — attach exactly one repo to read compose from.
   */
  private async resolveTemplate(workspaceId: string, templateId: string | null): Promise<ResolvedTemplate | null> {
    if (!templateId) return null;
    const tpl = await this.prisma.client.envTemplate.findUnique({
      where: { id: templateId },
      select: {
        id: true,
        slug: true,
        workspaceId: true,
        routingMode: true,
        routingBaseDomain: true,
        qaBrowserMode: true,
        composeFile: true,
        repos: { select: { repoId: true, baseBranch: true } },
      },
    });
    if (!tpl || tpl.workspaceId !== workspaceId) {
      throw new BadRequestException("Template not found in this workspace");
    }
    // Demo mode: only the vibe-aquarium template is permitted. Combined with
    // the workspace-scoping check above, this prevents pointing at any other
    // (or another workspace's) template.
    if (this.demo.enabled && tpl.slug !== this.demo.templateSlug) {
      throw new ForbiddenException("Only the vibe-aquarium demo environment can be created in demo mode");
    }
    // A template with an empty composeFile MUST attach exactly one repo —
    // the materializer will read that repo's own docker-compose.yml from
    // disk after we sync-clone it below.
    if (!tpl.composeFile.trim() && tpl.repos.length !== 1) {
      throw new BadRequestException(
        "Template has no composeFile and " +
          (tpl.repos.length === 0
            ? "no repos attached — attach exactly one repo whose root has a docker-compose.yml"
            : `${tpl.repos.length} repos attached — exactly one is required so we know which docker-compose.yml to use`)
      );
    }
    return {
      slug: tpl.slug,
      workspaceId: tpl.workspaceId,
      routingMode: tpl.routingMode,
      routingBaseDomain: tpl.routingBaseDomain,
      qaBrowserMode: tpl.qaBrowserMode,
      composeFile: tpl.composeFile,
      repos: tpl.repos,
    };
  }

  /**
   * QA browser mode: template-backed envs inherit unconditionally (the
   * template author decides what mode to ship). Custom-compose envs let
   * the user pick at create time.
   */
  private resolveQaBrowserMode(template: ResolvedTemplate | null, dto: CreateEnvDto): QaBrowserMode {
    if (template) return template.qaBrowserMode;
    return dto.qaBrowserMode ?? QaBrowserMode.sidecar;
  }

  /**
   * Routing config: a template-backed env inherits unconditionally (the
   * template owns the compose, so the mode must match what the template was
   * authored for). For custom-compose envs the client picks.
   */
  private resolveRouting(
    template: ResolvedTemplate | null,
    dto: CreateEnvDto,
    computeTarget: ComputeTarget
  ): { routingMode: RoutingMode; routingBaseDomain: string | null } {
    let routingMode: RoutingMode;
    let routingBaseDomain: string | null;
    if (template) {
      routingMode = template.routingMode;
      routingBaseDomain = template.routingBaseDomain;
    } else {
      routingMode = dto.routingMode ?? RoutingMode.port;
      routingBaseDomain = dto.routingBaseDomain ?? null;
      // Match the template-create default: subdomain without an explicit base
      // domain falls back to the install's routing domain.
      if (routingMode === RoutingMode.subdomain && !routingBaseDomain) {
        routingBaseDomain = defaultRoutingBaseDomain();
      }
    }

    // Fargate envs are subdomain-only: port mode means "published host ports
    // on the platform server", which doesn't exist when the containers run
    // in the client's cloud — the UI would render dead localhost links.
    if (computeTarget === "fargate" && routingMode !== "subdomain") {
      throw new BadRequestException(
        template
          ? `Template "${template.slug}" uses port routing, which Fargate envs don't support. ` +
              `Pick a subdomain-routed template or create the env on "local".`
          : `Fargate envs require subdomain routing — set routingMode to "subdomain".`
      );
    }

    return { routingMode, routingBaseDomain };
  }

  /**
   * Template with repos owns the repo *list*, but the client may still
   * override each repo's base branch at create time (the New Environment
   * form's per-repo branch picker). Overrides are keyed by repoId; an
   * absent or empty override falls back to the template's configured
   * branch, and entries for repos the template doesn't attach are ignored.
   * Without a template we use the client-provided repos wholesale.
   */
  private async resolveRepos(
    workspaceId: string,
    template: ResolvedTemplate | null,
    dto: CreateEnvDto
  ): Promise<RepoBaseInput[]> {
    if (template && template.repos.length > 0) {
      const overrides = new Map<string, string | null>((dto.repos ?? []).map((r) => [r.id, r.baseBranch] as const));
      return template.repos.map((r) => ({
        id: r.repoId,
        baseBranch: overrides.get(r.repoId) ?? r.baseBranch,
      }));
    }
    const repos = dto.repos ?? [];
    if (repos.length > 0) {
      const count = await this.prisma.client.repo.count({
        where: { id: { in: repos.map((r) => r.id) }, workspaceId },
      });
      if (count !== repos.length) {
        throw new BadRequestException("Some repos do not belong to this workspace");
      }
    }
    return repos;
  }

  /**
   * Compile the spec now that the target is known: the generated compose
   * differs between targets (peer addressing above all), and the target is
   * fixed for the life of the env, so compiling once at creation is correct.
   */
  private compileServiceSpec(
    userServiceSpec: ParsedServiceSpec | null,
    computeTarget: ComputeTarget
  ): CompiledServiceSpec | null {
    const compiledSpec = userServiceSpec
      ? this.envSpec.compile({ spec: userServiceSpec, target: computeTarget })
      : null;
    if (compiledSpec) {
      // The generated file still goes through the same gate a hand-written
      // one does. The compiler is trusted, but "trusted" is not a thing the
      // security boundary should have to know about.
      assertComposeOrBadRequest(compiledSpec.composeYaml);
    }
    return compiledSpec;
  }

  private logCreationIntent(args: {
    title: string;
    workspaceId: string;
    userId: string;
    repos: RepoBaseInput[];
    userServiceSpec: ParsedServiceSpec | null;
    compiledSpec: CompiledServiceSpec | null;
  }): void {
    const { title, workspaceId, userId, repos, userServiceSpec, compiledSpec } = args;
    this.logger.info(
      `Creating env "${title}" in workspace ${workspaceId} by user ${userId}` +
        (repos.length > 0 ? ` with ${repos.length} repo(s)` : "") +
        (compiledSpec ? ` from a service spec (${Object.keys(userServiceSpec!.services).length} service(s))` : "")
    );
  }

  /** The env row itself — the single prisma create every later step hangs off. */
  private async persistEnv(args: {
    workspaceId: string;
    userId: string;
    title: string;
    description: string | null;
    userComposeFile: string | null;
    userServiceSpec: ParsedServiceSpec | null;
    compiledSpec: CompiledServiceSpec | null;
    templateId: string | null;
    templateVars: Record<string, string>;
    routingMode: RoutingMode;
    routingBaseDomain: string | null;
    qaBrowserMode: QaBrowserMode;
    computeTarget: ComputeTarget;
    destination: FargateDestination;
    managedSizeId: string | null;
    repos: RepoBaseInput[];
  }): Promise<CreatedEnv> {
    return this.prisma.client.env.create({
      data: {
        workspaceId: args.workspaceId,
        title: args.title,
        description: args.description,
        // Provisioning begins the moment this returns (scheduleProvisioning),
        // so the env IS starting. The column default is `stopped`, which was
        // accurate when a human had to press Start — now it means the UI
        // greets a brand-new env with "stopped", no progress indicator and a
        // preview that says "start the container", for however long the env
        // clones take. The first thing anyone sees is a lie.
        //
        // scheduleProvisioning marks the env `error` if it cannot get as far
        // as starting, so this cannot sit here forever.
        containerStatus: ContainerStatus.Starting,
        composeFile: args.compiledSpec?.composeYaml ?? args.userComposeFile,
        ...(args.userServiceSpec
          ? {
              serviceSpec: args.userServiceSpec as unknown as object,
              specSecrets: args.compiledSpec!.secrets as unknown as object,
            }
          : {}),
        templateId: args.templateId,
        templateVars: args.templateVars as unknown as object,
        routingMode: args.routingMode,
        routingBaseDomain: args.routingBaseDomain,
        qaBrowserMode: args.qaBrowserMode,
        computeTarget: args.computeTarget,
        fargateDestination: args.destination,
        ...(args.destination === "managed"
          ? {
              managedSizeId: args.managedSizeId,
              fargateManagedConnection: { ...this.fargateConnections.snapshotForCreation() },
            }
          : {}),
        // Fargate envs must run the AI inside the sandbox, never in-process
        // on the platform host — pin the containerized engine. The context
        // builder enforces the same pin at runtime regardless of this row.
        ...(args.computeTarget === "fargate" ? { chatEngine: "claude_code" as ChatEngine } : {}),
        createdById: args.userId,
        envRepos: {
          create: args.repos.map((r) => ({
            repoId: r.id,
            baseBranch: r.baseBranch,
          })),
        },
        document: { create: {} },
      },
      include: {
        envRepos: {
          select: {
            id: true,
            repo: {
              select: {
                name: true,
                clone: { select: { localPath: true, cloneStatus: true } },
              },
            },
          },
        },
      },
    });
  }

  /**
   * Seed the built-in agents' opening sessions. Order matters: DevOps is
   * seeded LAST so it lands as the default-selected session on a fresh env
   * (chat picks the most recent). Each greeting sees the env's repos; only
   * DevOps also gets compose context (it renders after scanning the clones
   * so it can open with context instead of interviewing the user).
   */
  private async seedBuiltInAgentSessions(
    env: CreatedEnv,
    args: {
      userId: string;
      workspaceId: string;
      title: string;
      description: string | null;
      userComposeFile: string | null;
      templateId: string | null;
    }
  ): Promise<void> {
    const { userId, workspaceId, title, description, userComposeFile, templateId } = args;
    const greetingRepos = env.envRepos.map((er) => ({
      name: er.repo.name,
      cloneLocalPath: er.repo.clone?.localPath ?? null,
      cloneStatus: er.repo.clone?.cloneStatus ?? null,
    }));

    const qa = await this.agentSeed.ensureQaAgent(workspaceId);
    await this.seedAgentSession(env.id, userId, qa.id, () =>
      this.agentSeed.renderQaGreeting({ envTitle: title, envDescription: description, repos: greetingRepos })
    );

    const security = await this.agentSeed.ensureSecurityAgent(workspaceId);
    await this.seedAgentSession(env.id, userId, security.id, () =>
      this.agentSeed.renderSecurityGreeting({ envTitle: title, envDescription: description, repos: greetingRepos })
    );

    const devops = await this.agentSeed.ensureDevOpsAgent(workspaceId);
    await this.seedAgentSession(env.id, userId, devops.id, () =>
      this.agentSeed.renderDevOpsGreeting({
        envTitle: title,
        envDescription: description,
        repos: greetingRepos,
        userProvidedCompose: !!userComposeFile || !!templateId,
        // Demo envs auto-start after provisioning, so greet with a "ready"
        // message instead of asking the visitor to start the env.
        demoReady: this.demo.enabled,
        // Every env now provisions on creation (scheduleProvisioning), so
        // "Shall I start?" would be asking about work already underway.
        autoStarting: true,
      })
    );
  }

  private async seedAgentSession(
    envId: string,
    userId: string,
    agentId: string,
    render: () => Promise<{ content: string; suggestions: string[] }>
  ): Promise<void> {
    const agentRecord = await this.prisma.client.agent.findUnique({
      where: { id: agentId },
      select: { name: true },
    });
    if (!agentRecord) return;
    const { content, suggestions } = await render();
    const session = await this.prisma.client.chatSession.create({
      data: { envId, userId, agentId, title: agentRecord.name },
    });
    await this.prisma.client.message.create({
      data: {
        envId,
        userId,
        sessionId: session.id,
        role: "assistant",
        content,
        metadata: { suggestions },
      },
    });
  }

  /**
   * Seed the Orchestrator session (no bound agent) LAST, so it is the
   * default-selected tab — sessions are ordered createdAt desc.
   *
   * This is the session a person should land in. The Orchestrator can change
   * application code AND it has every enabled workspace agent available as a
   * sub-agent (see McpAssemblyService: orchestrator mode exposes each agent's
   * persona, tools and skills through the `Task` tool). So "the env won't come
   * up" gets routed to DevOps and "write tests for this" to QA without the
   * user having to know which tab to be in — while landing on DevOps directly,
   * as we used to, means "add a feature" is answered with a refusal and an
   * instruction to go switch agents.
   *
   * The specialized agents keep their own sessions in the sidebar for anyone
   * who wants to talk to one of them directly.
   */
  private async seedOrchestratorSession(envId: string, userId: string, title: string): Promise<void> {
    const content = this.demo.enabled
      ? `👋 Hi! I'm your build assistant for **${title}**.\n\n` +
        `Your environment is **already up and running**, so you can start ` +
        `right away. Tell me what you'd like to build or change — describe it ` +
        `in your own words (any language works) and I'll make it happen. ` +
        `Watch the live app update in the **preview** (👁 on the right).`
      : `👋 I'm your assistant for **${title}** — start here.\n\n` +
        `I'm **bringing the environment up now**; it'll be a few minutes on the ` +
        `first build. In the meantime, tell me what you want to build, change ` +
        `or check (any language works).\n\n` +
        `I work with your specialist agents — **DevOps** for anything about ` +
        `getting the environment running, **QA** for tests, **Security** for ` +
        `reviews — and bring them in myself when a question is theirs. You can ` +
        `also open any of them directly from the sidebar.`;

    const suggestions = this.demo.enabled
      ? ["Add a new feature", "Change how it looks", "Fix something"]
      : ["What's in this environment?", "Is the environment up yet?", "Add a new feature"];

    const session = await this.prisma.client.chatSession.create({
      data: { envId, userId, agentId: null, title: this.demo.enabled ? "Build" : "Assistant" },
    });
    await this.prisma.client.message.create({
      data: {
        envId,
        userId,
        sessionId: session.id,
        role: "assistant",
        content,
        metadata: { suggestions },
      },
    });
  }

  /**
   * Materialize the custom compose on disk so the DevOps agent can read
   * it immediately. Asset files (schemas, configs) are uploaded via the
   * separate multipart endpoint and materialized under envDir/assets/.
   */
  private async materializeEnvSources(args: {
    workspaceId: string;
    env: CreatedEnv;
    userComposeFile: string | null;
    templateId: string | null;
    template: ResolvedTemplate | null;
    templateVars: Record<string, string>;
  }): Promise<void> {
    const { workspaceId, env, userComposeFile, templateId, template, templateVars } = args;
    if (userComposeFile) {
      try {
        await this.storage.writeCompose(workspaceId, env.id, userComposeFile);
      } catch (err) {
        this.logger.error(`Failed to materialize custom compose for env ${env.id}: ${err}`);
      }
      return;
    }
    if (!templateId) return;
    // Template path: materialize compose + assets + .env into the env dir.
    // We deliberately do NOT write env.composeFile here — the rendered
    // compose lives at `<envDir>/docker-compose.yml`, which is visible to
    // the DevOps agent on turn 1 and picked up by DockerService via its
    // env-root compose resolution path at Start time. Leaving the field
    // null keeps the UI's "paste your compose" editor out of the way.

    // When the template has no composeFile, the materializer needs to read
    // the repo's own docker-compose.yml from disk — but env-clones are
    // normally scheduled async after the 201 response. For this path only,
    // sync-clone the repo first so the file exists at materialize time.
    const templateUsesRepoCompose = !template?.composeFile.trim();
    if (templateUsesRepoCompose && env.envRepos.length > 0) {
      for (const er of env.envRepos) {
        const result = await this.envClones.ensureEnvClone(er.id);
        if ("error" in result) {
          await this.portAllocator.releaseForEnv(env.id).catch(() => {});
          // Clones for the repos that succeeded before this one are already
          // on disk. Soft-deleting alone would strand them: the env is gone
          // from every UI, so nothing ever comes back to clean them up.
          await this.envClones.removeEnvClones(env.id).catch((err) => {
            this.logger.error(`Rollback cleanup failed for env ${env.id}: ${err}`);
          });
          await this.prisma.client.env.update({
            where: { id: env.id },
            data: { deletedAt: new Date() },
          });
          throw new BadRequestException(
            `Cannot materialize template "${template?.slug ?? templateId}": ` +
              `${result.error}. The template uses the repo's own ` +
              "docker-compose.yml so the repo must be cloned before the env " +
              "can start."
          );
        }
      }
    }

    try {
      await this.templateMaterializer.materialize({
        envId: env.id,
        workspaceId,
        templateId,
        userVars: templateVars,
      });
      this.logger.info(`Env ${env.id} materialized from template ${template?.slug ?? templateId}`);
    } catch (err) {
      // Best-effort rollback: release any ports we managed to grab, and
      // soft-delete the env so the UI doesn't show a broken shell.
      this.logger.error(`Template materialization failed for env ${env.id}: ${err}`);
      await this.portAllocator.releaseForEnv(env.id).catch(() => {});
      // The materializer has already written the env dir (compose, assets,
      // .env) and clones may exist too — drop the whole thing rather than
      // leaving an invisible soft-deleted env's files behind forever.
      await this.envClones.removeEnvClones(env.id).catch((cleanupErr) => {
        this.logger.error(`Rollback cleanup failed for env ${env.id}: ${cleanupErr}`);
      });
      await this.prisma.client.env.update({
        where: { id: env.id },
        data: { deletedAt: new Date() },
      });
      throw err;
    }
  }

  /**
   * Background env-clone creation, then build + start — detached so none of it
   * can delay the 201.
   *
   * Defining an env *is* the request to have it running: nobody creates one in
   * order to look at a Start button. So provisioning begins immediately,
   * instead of leaving the env parked until someone clicks Start or asks the
   * DevOps agent to bring it up.
   *
   * Build + start has to wait for the env clones. An env clone copies from the
   * workspace repo, which is itself still cloning in the background
   * (workspaces.create → repos.add), so ensureEnvClone answers
   * `{ error: "not ready" }` until that lands — poll each one, THEN start.
   * Kicking `compose up --build` before the build context exists just fails.
   */
  private scheduleProvisioning(env: CreatedEnv): void {
    const envRepoIds = env.envRepos.map((er) => er.id);
    if (envRepoIds.length > 0) {
      this.logger.info(`Scheduling env-clone setup for ${envRepoIds.length} repo(s) in env ${env.id}`);
    }
    setImmediate(() => {
      void (async () => {
        try {
          for (const id of envRepoIds) {
            const ok = await this.ensureEnvCloneReady(id, env.id);
            if (!ok) {
              this.logger.error(`Auto-start aborted: env clone ${id} not ready in time for env ${env.id}`);
              await this.markProvisioningFailed(
                env.id,
                "The environment's repository clones were not ready in time, so it could not be " +
                  "started automatically. Press Start to retry, or ask the DevOps agent."
              );
              return;
            }
          }
          this.logger.info(`Auto-start: building + starting env ${env.id}`);
          const driver = await this.compute.driverFor(env.id);
          await driver.startEnvironment(env.id);
        } catch (err) {
          // Never surface as a creation failure — the env exists and is
          // startable by hand; only the convenience of the auto-start is lost.
          // But it must NOT be left reading as "starting": the env is created
          // in that state precisely because provisioning was about to begin.
          this.logger.error(`env ${env.id} setup/auto-start failed: ${err}`);
          await this.markProvisioningFailed(
            env.id,
            `Automatic start failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })();
    });
  }

  /**
   * Record that automatic provisioning gave up, so the env stops reading as
   * "starting". Guarded on the status still being `starting`: by the time we
   * get here the compute driver may already have moved the env on (it sets
   * `building` / `running` / `error` itself), and clobbering that would
   * replace a real outcome with our own.
   */
  private async markProvisioningFailed(envId: string, message: string): Promise<void> {
    try {
      await this.prisma.client.env.updateMany({
        where: { id: envId, containerStatus: ContainerStatus.Starting },
        data: { containerStatus: ContainerStatus.Error, containerError: message },
      });
    } catch (err) {
      this.logger.error(`Could not mark env ${envId} as failed: ${err}`);
    }
  }

  /**
   * Poll ensureEnvClone until the env clone is fully materialized (its source
   * workspace repo finished its background clone). Returns false if it never
   * becomes ready within the budget. Used by demo auto-start so we don't kick
   * `docker compose up --build` before the build context exists.
   */
  private async ensureEnvCloneReady(envRepoId: string, envId: string, attempts = 60, delayMs = 3000): Promise<boolean> {
    for (let i = 0; i < attempts; i++) {
      try {
        const res = await this.envClones.ensureEnvClone(envRepoId);
        if (res && "localPath" in res) return true;
        // Nothing to wait for: a sandbox env clones inside its own task.
        if (res && "skipped" in res) return true;
        if (i === 0 || i % 5 === 0) {
          this.logger.info(
            `Waiting on env clone ${envRepoId} for env ${envId}: ${
              "error" in res ? res.error : "pending"
            } (attempt ${i + 1}/${attempts})`
          );
        }
      } catch (err) {
        this.logger.warn(`ensureEnvClone(${envRepoId}) threw: ${err}`);
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
    return false;
  }
}
