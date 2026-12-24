import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import type { CreateSessionDto, RenameSessionDto } from "./dto/chat.dto";
import { PrismaService } from "../prisma/prisma.service";
import type { ChatMode } from "./chat-mode";
import { WorkspaceAccessService } from "../common/workspace-access.service";

@Injectable()
export class SessionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService
  ) {}

  private async assertEnv(userId: string, workspaceId: string, envId: string) {
    await this.access.member(userId, workspaceId);
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { workspaceId: true, deletedAt: true },
    });
    if (!env || env.workspaceId !== workspaceId || env.deletedAt) {
      throw new NotFoundException("Env not found");
    }
  }

  async list(userId: string, workspaceId: string, envId: string) {
    await this.assertEnv(userId, workspaceId, envId);
    const sessions = await this.prisma.client.chatSession.findMany({
      where: { envId, userId },
      orderBy: { createdAt: "desc" },
      include: {
        _count: { select: { messages: true } },
        agent: { select: { id: true, slug: true, name: true } },
        delegatedTask: { select: { status: true } },
      },
    });
    const legacyCount = await this.prisma.client.message.count({
      where: { envId, userId, sessionId: null },
    });
    return {
      sessions: sessions.map((s) => ({
        id: s.id,
        title: s.title,
        createdAt: s.createdAt,
        messageCount: s._count.messages,
        agent: s.agent,
        // "chat" (a thread a human talks to) vs "task" (one delegated unit
        // of work). The sidebar used to infer this from `agent != null`,
        // which now picks up delegated task sessions too.
        kind: s.kind,
        mode: s.mode,
        origin: s.origin,
        parentSessionId: s.parentSessionId,
        taskStatus: s.delegatedTask?.status ?? null,
      })),
      legacyCount,
    };
  }

  async create(userId: string, workspaceId: string, envId: string, dto: CreateSessionDto) {
    await this.assertEnv(userId, workspaceId, envId);
    const title = dto.title ?? null;
    const agentId = dto.agentId ?? null;

    if (agentId) {
      const agent = await this.prisma.client.agent.findUnique({
        where: { id: agentId },
      });
      if (!agent || agent.workspaceId !== workspaceId) {
        throw new BadRequestException("Invalid agentId");
      }
    }

    const session = await this.prisma.client.chatSession.create({
      data: { envId, userId, title, agentId },
      include: { agent: { select: { id: true, slug: true, name: true } } },
    });
    return {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      messageCount: 0,
      agent: session.agent,
    };
  }

  async rename(userId: string, workspaceId: string, envId: string, sessionId: string, dto: RenameSessionDto) {
    await this.assertEnv(userId, workspaceId, envId);
    const session = await this.prisma.client.chatSession.findUnique({
      where: { id: sessionId },
    });
    if (!session || session.envId !== envId || session.userId !== userId) {
      throw new NotFoundException("Session not found");
    }
    const data: { title?: string | null } = {};
    if (dto.title !== undefined) data.title = dto.title;
    const updated = await this.prisma.client.chatSession.update({
      where: { id: sessionId },
      data,
    });
    return {
      id: updated.id,
      title: updated.title,
      createdAt: updated.createdAt,
    };
  }

  /**
   * Switch a session's mode. Approving a plan returns it to "build"
   * automatically (ChatStreamService); this is the manual control.
   */
  async setMode(userId: string, workspaceId: string, envId: string, sessionId: string, mode: ChatMode) {
    await this.assertSessionOwned(userId, workspaceId, envId, sessionId);
    await this.prisma.client.chatSession.update({
      where: { id: sessionId },
      data: { mode },
    });
    return { ok: true, mode };
  }

  async delete(userId: string, workspaceId: string, envId: string, sessionId: string) {
    await this.assertEnv(userId, workspaceId, envId);
    const session = await this.prisma.client.chatSession.findUnique({
      where: { id: sessionId },
    });
    if (!session || session.envId !== envId || session.userId !== userId) {
      throw new NotFoundException("Session not found");
    }
    await this.prisma.client.$transaction([
      this.prisma.client.message.deleteMany({ where: { sessionId } }),
      this.prisma.client.chatSession.delete({ where: { id: sessionId } }),
    ]);
    return { ok: true };
  }

  async validateForPost(
    userId: string,
    workspaceId: string,
    envId: string,
    sessionId: string
  ): Promise<{ taskId: string; userId: string; title: string | null } | null> {
    await this.assertEnv(userId, workspaceId, envId);
    const owned = await this.prisma.client.chatSession.findUnique({
      where: { id: sessionId },
      select: { envId: true, userId: true, title: true },
    });
    if (!owned || owned.envId !== envId || owned.userId !== userId) return null;
    return { taskId: owned.envId, userId: owned.userId, title: owned.title };
  }

  // Internal helper used by messages flow — checks session ownership or throws.
  async assertSessionOwned(userId: string, workspaceId: string, envId: string, sessionId: string) {
    await this.assertEnv(userId, workspaceId, envId);
    const owned = await this.prisma.client.chatSession.findUnique({
      where: { id: sessionId },
      select: { envId: true, userId: true, title: true },
    });
    if (!owned || owned.envId !== envId || owned.userId !== userId) {
      throw new ForbiddenException("Invalid session");
    }
    return owned;
  }
}
