import { ConflictException, GoneException, Injectable, NotFoundException } from "@nestjs/common";
import { randomBytes } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import type { CreateInvitationDto } from "./dto/invitation.dto";

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TOKEN_BYTES = 24;

@Injectable()
export class InvitationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService
  ) {}

  async create(userId: string, workspaceId: string, dto: CreateInvitationDto) {
    await this.access.admin(userId, workspaceId);

    const invitation = await this.prisma.client.invitation.create({
      data: {
        workspaceId,
        email: dto.email ?? null,
        token: randomBytes(TOKEN_BYTES).toString("base64url"),
        role: dto.role,
        invitedById: userId,
        expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
      },
    });
    return {
      id: invitation.id,
      token: invitation.token,
      email: invitation.email,
      role: invitation.role,
      expiresAt: invitation.expiresAt,
    };
  }

  /** Public — no auth. Exposes minimal info so anyone with the link can preview. */
  async lookup(token: string) {
    const invitation = await this.requireUsableInvitation(token);
    return {
      workspace: invitation.workspace,
      role: invitation.role,
      email: invitation.email,
      invitedBy: invitation.invitedBy,
    };
  }

  async accept(userId: string, token: string) {
    const invitation = await this.requireUsableInvitation(token);

    const existing = await this.prisma.client.workspaceMember.findUnique({
      where: {
        workspaceId_userId: {
          workspaceId: invitation.workspaceId,
          userId,
        },
      },
    });
    if (existing) {
      throw new ConflictException({
        error: "Already a member",
        workspaceId: invitation.workspaceId,
      });
    }

    await this.prisma.client.$transaction([
      this.prisma.client.workspaceMember.create({
        data: {
          workspaceId: invitation.workspaceId,
          userId,
          role: invitation.role,
        },
      }),
      this.prisma.client.invitation.update({
        where: { id: invitation.id },
        data: { acceptedAt: new Date() },
      }),
    ]);
    return { workspaceId: invitation.workspaceId };
  }

  /** Loads an invitation and rejects missing, expired, or already-used ones. */
  private async requireUsableInvitation(token: string) {
    const invitation = await this.prisma.client.invitation.findUnique({
      where: { token },
      include: {
        workspace: { select: { id: true, name: true, description: true } },
        invitedBy: { select: { name: true, email: true } },
      },
    });
    if (!invitation) throw new NotFoundException("Invitation not found");
    if (invitationExpired(invitation.expiresAt)) throw new GoneException("Invitation expired");
    if (invitation.acceptedAt) throw new GoneException("Invitation already used");
    return invitation;
  }
}

function invitationExpired(expiresAt: Date | null): boolean {
  return Boolean(expiresAt && expiresAt < new Date());
}
