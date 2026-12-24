import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";

export const WORKSPACE_ROLES = ["admin", "member"] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

@Injectable()
export class MembersService {
  constructor(
    @InjectPinoLogger(MembersService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService
  ) {}

  async list(userId: string, workspaceId: string) {
    await this.access.member(userId, workspaceId);
    const members = await this.prisma.client.workspaceMember.findMany({
      where: { workspaceId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            name: true,
            positions: true,
            bio: true,
          },
        },
      },
      orderBy: { joinedAt: "asc" },
    });
    const me = members.find((m) => m.userId === userId);
    const canManageRoles = me?.role === "admin";
    return members.map((m) => ({
      id: m.id,
      role: m.role,
      joinedAt: m.joinedAt,
      user: m.user,
      isMe: m.userId === userId,
      canManageRoles,
    }));
  }

  /**
   * Promote a member to admin, or demote one back.
   *
   * Admin-only, and guarded against removing the last admin: a workspace with
   * no admin can never get one back through the product — only by editing the
   * database. The check counts admins rather than special-casing "yourself",
   * because demoting the other admin when you are already a member is the same
   * dead end arrived at from the other side.
   */
  async setRole(userId: string, workspaceId: string, memberId: string, role: WorkspaceRole) {
    await this.access.admin(userId, workspaceId);

    const target = await this.prisma.client.workspaceMember.findUnique({
      where: { id: memberId },
      select: { id: true, role: true, workspaceId: true, userId: true, user: { select: { email: true } } },
    });
    if (!target || target.workspaceId !== workspaceId) {
      throw new NotFoundException("Member not found");
    }
    if (target.role === role) return { role };

    if (role === "member") {
      const admins = await this.prisma.client.workspaceMember.count({
        where: { workspaceId, role: "admin" },
      });
      if (admins <= 1) {
        throw new BadRequestException("This is the workspace's only admin — promote someone else to admin first.");
      }
    }

    await this.prisma.client.workspaceMember.update({
      where: { id: memberId },
      data: { role },
    });
    this.logger.info(
      `Workspace ${workspaceId}: ${target.user.email} role ${target.role} → ${role} (by user=${userId})`
    );
    return { role };
  }

  /**
   * Remove a member from the workspace. Admin-only.
   *
   * This deletes the membership, not the person: the user row, their chat
   * history, and their workspace memories all survive, so re-inviting them
   * restores access with their context intact. That is deliberate — a
   * teammate who leaves a project shouldn't take the project's transcript
   * with them.
   *
   * Removing yourself is refused. Leaving a workspace is a different action
   * with a different confirmation ("you will lose access"), and an admin who
   * removes their own last membership by misclicking the wrong row has no way
   * back in through the product. For the same reason the last admin can't be
   * removed either — though in practice that case is already unreachable,
   * since the only way to be the sole admin here is to be the caller.
   */
  async remove(userId: string, workspaceId: string, memberId: string) {
    await this.access.admin(userId, workspaceId);

    const target = await this.prisma.client.workspaceMember.findUnique({
      where: { id: memberId },
      select: { id: true, role: true, workspaceId: true, userId: true, user: { select: { email: true } } },
    });
    if (!target || target.workspaceId !== workspaceId) {
      throw new NotFoundException("Member not found");
    }
    if (target.userId === userId) {
      throw new BadRequestException("You can't remove yourself from the workspace.");
    }
    if (target.role === "admin") {
      const admins = await this.prisma.client.workspaceMember.count({
        where: { workspaceId, role: "admin" },
      });
      if (admins <= 1) {
        throw new BadRequestException("This is the workspace's only admin — promote someone else to admin first.");
      }
    }

    await this.prisma.client.workspaceMember.delete({ where: { id: memberId } });
    this.logger.info(`Workspace ${workspaceId}: removed member ${target.user.email} (by user=${userId})`);
    return { removed: true };
  }
}
