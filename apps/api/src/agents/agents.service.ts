import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@withvibe/db";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { AgentGreetingService } from "./agent-greeting.service";
import { CloneSeedService } from "./clone-seed.service";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";

import type { CreateAgentDto, UpdateAgentDto } from "./dto/agent.dto";

function slugifyName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || "agent"
  );
}

@Injectable()
export class AgentsService {
  constructor(
    @InjectPinoLogger(AgentsService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService,
    private readonly greetings: AgentGreetingService,
    private readonly cloneSeed: CloneSeedService
  ) {}

  async listForEnv(userId: string, workspaceId: string, envId: string) {
    await this.access.member(userId, workspaceId);
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { workspaceId: true, deletedAt: true },
    });
    if (!env || env.workspaceId !== workspaceId || env.deletedAt) {
      throw new NotFoundException("Env not found");
    }

    this.logger.debug(`Listing agents for workspace=${workspaceId} env=${envId}`);

    const agents = await this.prisma.client.agent.findMany({
      where: { workspaceId },
      orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
      include: {
        _count: {
          select: {
            skills: {
              where: {
                OR: [{ scope: "workspace" }, { scope: "env", envId }],
              },
            },
            files: {
              where: {
                OR: [{ scope: "workspace" }, { scope: "env", envId }],
              },
            },
          },
        },
      },
    });

    const disabledRows = await this.prisma.client.envAgentDisabled.findMany({
      where: { envId },
      select: { agentId: true },
    });
    const disabledSet = new Set(disabledRows.map((r) => r.agentId));

    return agents.map((a) => ({
      id: a.id,
      slug: a.slug,
      name: a.name,
      description: a.description,
      builtIn: a.builtIn,
      pinned: a.pinned,
      skillCount: a._count.skills,
      fileCount: a._count.files,
      disabledInEnv: disabledSet.has(a.id),
    }));
  }

  async listForWorkspace(userId: string, workspaceId: string) {
    await this.access.member(userId, workspaceId);
    const agents = await this.prisma.client.agent.findMany({
      where: { workspaceId },
      orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
      select: {
        id: true,
        slug: true,
        name: true,
        description: true,
        builtIn: true,
        pinned: true,
        position: true,
        toolToggles: true,
        kind: true,
        cloneForUserId: true,
        cloneForUser: { select: { id: true, name: true, email: true } },
        createdAt: true,
        updatedAt: true,
      },
    });
    return agents.map((a) => ({
      ...a,
      canEdit: this.canEditAgent(a, userId),
      canDelete: this.canDeleteAgent(a, userId),
    }));
  }

  /**
   * Built-in agents ARE editable — a workspace has to be able to tell its
   * DevOps/QA/Security agents how *this* company works, and re-authoring the
   * whole persona as a custom agent to change two sentences is not a real
   * answer. Nothing clobbers the edit: AgentSeedService only ever fills in
   * missing rows, it never rewrites an agent that already exists.
   *
   * They still cannot be deleted — see canDeleteAgent.
   */
  private canEditAgent(a: { kind: string; cloneForUserId: string | null }, userId: string): boolean {
    if (a.kind === "member_clone") return a.cloneForUserId === userId;
    return true;
  }

  /**
   * Deleting a built-in is not a thing: env creation seeds DevOps/QA/Security
   * by slug, so the row would come straight back on the next env — and the
   * orchestrator's sub-agent roster is built from exactly these. Per-env
   * `setEnvDisabled` is the supported way to get one out of the way.
   */
  private canDeleteAgent(
    a: { builtIn: boolean; kind: string; cloneForUserId: string | null },
    userId: string
  ): boolean {
    if (a.builtIn) return false;
    return this.canEditAgent(a, userId);
  }

  async detail(userId: string, workspaceId: string, agentId: string, envId: string | null) {
    await this.access.member(userId, workspaceId);
    const agent = await this.prisma.client.agent.findUnique({
      where: { id: agentId },
    });
    if (!agent || agent.workspaceId !== workspaceId) {
      throw new NotFoundException("Agent not found");
    }

    this.logger.debug(`Agent detail: id=${agentId} slug=${agent.slug} workspace=${workspaceId} env=${envId ?? "none"}`);

    const skillWhere = envId
      ? {
          agentId,
          OR: [{ scope: "workspace" }, { scope: "env", envId }],
        }
      : { agentId, scope: "workspace" };

    const skills = await this.prisma.client.agentSkill.findMany({
      where: skillWhere,
      orderBy: [{ scope: "desc" }, { createdAt: "asc" }],
      select: {
        id: true,
        slug: true,
        name: true,
        description: true,
        content: true,
        scope: true,
        envId: true,
        source: true,
        enabled: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    const owner = agent.cloneForUserId
      ? await this.prisma.client.user.findUnique({
          where: { id: agent.cloneForUserId },
          select: { id: true, name: true, email: true },
        })
      : null;

    return {
      id: agent.id,
      slug: agent.slug,
      name: agent.name,
      description: agent.description,
      systemPrompt: agent.systemPrompt,
      greetingTemplate: agent.greetingTemplate,
      toolToggles: agent.toolToggles,
      builtIn: agent.builtIn,
      pinned: agent.pinned,
      kind: agent.kind,
      cloneForUser: owner,
      canEdit: this.canEditAgent(agent, userId),
      canDelete: this.canDeleteAgent(agent, userId),
      skills,
    };
  }

  async create(userId: string, workspaceId: string, input: CreateAgentDto) {
    await this.access.member(userId, workspaceId);

    const slug = await this.uniqueSlug(workspaceId, input.name);
    const greetingTemplate =
      input.greetingTemplate?.trim() ||
      (await this.greetings.generate({
        workspaceId,
        name: input.name,
        description: input.description,
        systemPrompt: input.systemPrompt,
      }));

    const agent = await this.prisma.client.agent.create({
      data: {
        workspaceId,
        slug,
        name: input.name,
        description: input.description,
        systemPrompt: input.systemPrompt,
        greetingTemplate,
        toolToggles: input.toolToggles ?? Prisma.DbNull,
        builtIn: false,
      },
    });

    this.logger.info(`Agent created: id=${agent.id} slug=${slug} workspace=${workspaceId} by user=${userId}`);
    return { id: agent.id, slug: agent.slug };
  }

  async update(userId: string, workspaceId: string, agentId: string, input: UpdateAgentDto) {
    await this.access.member(userId, workspaceId);
    const existing = await this.prisma.client.agent.findUnique({
      where: { id: agentId },
      select: {
        id: true,
        workspaceId: true,
        builtIn: true,
        kind: true,
        cloneForUserId: true,
      },
    });
    if (!existing || existing.workspaceId !== workspaceId) {
      throw new NotFoundException("Agent not found");
    }
    if (!this.canEditAgent(existing, userId)) {
      throw new BadRequestException("Only the clone's owner can edit this agent");
    }

    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.description !== undefined) data.description = input.description;
    if (input.systemPrompt !== undefined) data.systemPrompt = input.systemPrompt;
    if (input.greetingTemplate !== undefined) data.greetingTemplate = input.greetingTemplate;
    if (input.toolToggles !== undefined) data.toolToggles = input.toolToggles ?? Prisma.DbNull;
    if (input.pinned !== undefined) data.pinned = input.pinned;
    if (input.position !== undefined) data.position = input.position;

    await this.prisma.client.agent.update({
      where: { id: agentId },
      data,
    });
    this.logger.info(
      `Agent updated: id=${agentId} workspace=${workspaceId} by user=${userId} fields=${Object.keys(data).join(",")}`
    );
    return { ok: true };
  }

  async remove(userId: string, workspaceId: string, agentId: string) {
    await this.access.member(userId, workspaceId);
    const existing = await this.prisma.client.agent.findUnique({
      where: { id: agentId },
      select: {
        id: true,
        workspaceId: true,
        builtIn: true,
        kind: true,
        cloneForUserId: true,
      },
    });
    if (!existing || existing.workspaceId !== workspaceId) {
      throw new NotFoundException("Agent not found");
    }
    if (existing.builtIn) {
      throw new BadRequestException(
        "Built-in agents cannot be deleted — env creation would re-seed them. Disable it for an env instead."
      );
    }
    if (!this.canDeleteAgent(existing, userId)) {
      throw new BadRequestException("Only the clone's owner can delete this agent");
    }

    await this.prisma.client.agent.delete({ where: { id: agentId } });
    this.logger.info(`Agent deleted: id=${agentId} workspace=${workspaceId} by user=${userId}`);
    return { ok: true };
  }

  /**
   * Create a member-clone agent for the calling user. Seeded via Haiku from
   * their profile + recent messages. Users can have multiple clones (slug
   * collisions are auto-suffixed).
   */
  async createClone(userId: string, workspaceId: string) {
    await this.access.member(userId, workspaceId);

    const seed = await this.cloneSeed.generate({ userId, workspaceId });
    const slug = await this.uniqueSlug(workspaceId, seed.name);
    const greetingTemplate = await this.greetings.generate({
      workspaceId,
      name: seed.name,
      description: seed.description,
      systemPrompt: seed.systemPrompt,
    });

    const agent = await this.prisma.client.agent.create({
      data: {
        workspaceId,
        slug,
        name: seed.name,
        description: seed.description,
        systemPrompt: seed.systemPrompt,
        greetingTemplate,
        toolToggles: Prisma.DbNull,
        builtIn: false,
        kind: "member_clone",
        cloneForUserId: userId,
      },
    });
    this.logger.info(`Clone created: id=${agent.id} slug=${slug} workspace=${workspaceId} owner=${userId}`);
    return { id: agent.id, slug: agent.slug };
  }

  // ---------- skills -------------------------------------------------------
  //
  // A skill is the agent's standing instruction set: the part a workspace most
  // often needs to change ("always open a PR, never push to main", "our staging
  // DB is seeded by X"). Until now skills could only be written by the seeder or
  // by the agent itself via `save_skill`, so there was no way to tell a built-in
  // agent how this company works. These are the human-side CRUD.

  /** The agent, confirmed to be in this workspace and editable by this user. */
  private async editableAgent(userId: string, workspaceId: string, agentId: string) {
    await this.access.member(userId, workspaceId);
    const agent = await this.prisma.client.agent.findUnique({
      where: { id: agentId },
      select: { id: true, slug: true, workspaceId: true, builtIn: true, kind: true, cloneForUserId: true },
    });
    if (!agent || agent.workspaceId !== workspaceId) {
      throw new NotFoundException("Agent not found");
    }
    if (!this.canEditAgent(agent, userId)) {
      throw new BadRequestException("Only the clone's owner can edit this agent");
    }
    return agent;
  }

  /** The skill, confirmed to belong to an agent this user may edit. */
  private async editableSkill(userId: string, workspaceId: string, agentId: string, skillId: string) {
    await this.editableAgent(userId, workspaceId, agentId);
    const skill = await this.prisma.client.agentSkill.findUnique({
      where: { id: skillId },
      select: { id: true, agentId: true, slug: true, source: true },
    });
    if (!skill || skill.agentId !== agentId) {
      throw new NotFoundException("Skill not found");
    }
    return skill;
  }

  async createSkill(
    userId: string,
    workspaceId: string,
    agentId: string,
    input: { name: string; description: string; content: string; envId?: string | null }
  ) {
    const agent = await this.editableAgent(userId, workspaceId, agentId);
    const envId = input.envId ?? null;
    if (envId) {
      const env = await this.prisma.client.env.findUnique({
        where: { id: envId },
        select: { workspaceId: true, deletedAt: true },
      });
      if (!env || env.workspaceId !== workspaceId || env.deletedAt) {
        throw new NotFoundException("Env not found");
      }
    }

    const slug = await this.uniqueSkillSlug(agentId, envId, input.name);
    const skill = await this.prisma.client.agentSkill.create({
      data: {
        agentId,
        scope: envId ? "env" : "workspace",
        envId,
        slug,
        name: input.name,
        description: input.description,
        content: input.content,
        source: "user",
      },
      select: { id: true, slug: true },
    });
    this.logger.info(
      `Skill created: ${skill.slug} on agent=${agent.slug} (${agentId}) scope=${envId ? `env:${envId}` : "workspace"} by user=${userId}`
    );
    return skill;
  }

  async updateSkill(
    userId: string,
    workspaceId: string,
    agentId: string,
    skillId: string,
    input: { name?: string; description?: string; content?: string; enabled?: boolean }
  ) {
    const skill = await this.editableSkill(userId, workspaceId, agentId, skillId);

    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.description !== undefined) data.description = input.description;
    if (input.content !== undefined) data.content = input.content;
    if (input.enabled !== undefined) data.enabled = input.enabled;
    if (Object.keys(data).length === 0) return { ok: true };

    await this.prisma.client.agentSkill.update({ where: { id: skillId }, data });
    this.logger.info(
      `Skill updated: ${skill.slug} on agent=${agentId} by user=${userId} fields=${Object.keys(data).join(",")}`
    );
    return { ok: true };
  }

  /**
   * Remove a skill. A `seed` skill is turned OFF rather than deleted — the
   * seeder gap-fills missing seed slugs on the next env create, so a hard
   * delete would silently come back. Disabled skills stay out of the agent's
   * context (see AgentChatService.loadApplicableSkills) and can be switched
   * back on from the UI.
   */
  async removeSkill(userId: string, workspaceId: string, agentId: string, skillId: string) {
    const skill = await this.editableSkill(userId, workspaceId, agentId, skillId);

    if (skill.source === "seed") {
      await this.prisma.client.agentSkill.update({
        where: { id: skillId },
        data: { enabled: false },
      });
      this.logger.info(`Seed skill disabled (not deleted): ${skill.slug} on agent=${agentId} by user=${userId}`);
      return { disabled: true };
    }

    await this.prisma.client.agentSkill.delete({ where: { id: skillId } });
    this.logger.info(`Skill deleted: ${skill.slug} on agent=${agentId} by user=${userId}`);
    return { deleted: true };
  }

  private async uniqueSkillSlug(agentId: string, envId: string | null, name: string): Promise<string> {
    const base = slugifyName(name);
    let slug = base;
    let n = 1;
    while (true) {
      // findFirst, not findUnique: the `[agentId, envId, slug]` unique index is
      // nullable on envId, and Prisma won't accept a null in a compound-unique
      // lookup.
      const existing = await this.prisma.client.agentSkill.findFirst({
        where: { agentId, envId, slug },
        select: { id: true },
      });
      if (!existing) return slug;
      n += 1;
      slug = `${base}-${n}`;
    }
  }

  async setEnvDisabled(userId: string, workspaceId: string, envId: string, agentId: string, disabled: boolean) {
    await this.access.member(userId, workspaceId);
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { workspaceId: true, deletedAt: true },
    });
    if (!env || env.workspaceId !== workspaceId || env.deletedAt) {
      throw new NotFoundException("Env not found");
    }
    const agent = await this.prisma.client.agent.findUnique({
      where: { id: agentId },
      select: { workspaceId: true },
    });
    if (!agent || agent.workspaceId !== workspaceId) {
      throw new NotFoundException("Agent not found");
    }

    if (disabled) {
      await this.prisma.client.envAgentDisabled.upsert({
        where: { envId_agentId: { envId, agentId } },
        create: { envId, agentId },
        update: {},
      });
    } else {
      await this.prisma.client.envAgentDisabled.delete({ where: { envId_agentId: { envId, agentId } } }).catch(() => {
        /* already absent — treat as idempotent */
      });
    }
    return { disabled };
  }

  private async uniqueSlug(workspaceId: string, name: string): Promise<string> {
    const base = slugifyName(name);
    let slug = base;
    let n = 1;
    while (true) {
      const existing = await this.prisma.client.agent.findUnique({
        where: { workspaceId_slug: { workspaceId, slug } },
        select: { id: true },
      });
      if (!existing) return slug;
      n += 1;
      slug = `${base}-${n}`;
    }
  }
}
