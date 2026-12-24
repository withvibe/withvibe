import { Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import type { UpdateSecretDto, UpsertSecretDto } from "./dto/secret.dto";

/** The only projection the API ever returns — the value column stays out by construction. */
const SECRET_METADATA = { id: true, name: true, createdAt: true, updatedAt: true } as const;

@Injectable()
export class SecretsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService
  ) {}

  /**
   * Lists secret names + timestamps for the workspace. Values are NEVER
   * returned through the API surface — they only flow into materialization.
   */
  async list(userId: string, workspaceId: string) {
    await this.access.member(userId, workspaceId);
    return this.prisma.client.workspaceSecret.findMany({
      where: { workspaceId },
      select: SECRET_METADATA,
      orderBy: { name: "asc" },
    });
  }

  async upsert(userId: string, workspaceId: string, dto: UpsertSecretDto) {
    await this.access.admin(userId, workspaceId);
    return this.prisma.client.workspaceSecret.upsert({
      where: { workspaceId_name: { workspaceId, name: dto.name } },
      create: { workspaceId, name: dto.name, value: dto.value },
      update: { value: dto.value },
      select: SECRET_METADATA,
    });
  }

  async update(userId: string, workspaceId: string, name: string, dto: UpdateSecretDto) {
    await this.access.admin(userId, workspaceId);
    const existing = await this.requireSecret(workspaceId, name);
    return this.prisma.client.workspaceSecret.update({
      where: { id: existing.id },
      data: { value: dto.value },
      select: SECRET_METADATA,
    });
  }

  async delete(userId: string, workspaceId: string, name: string) {
    await this.access.admin(userId, workspaceId);
    const existing = await this.requireSecret(workspaceId, name);
    await this.prisma.client.workspaceSecret.delete({ where: { id: existing.id } });
    return { ok: true };
  }

  private async requireSecret(workspaceId: string, name: string): Promise<{ id: string }> {
    const existing = await this.prisma.client.workspaceSecret.findUnique({
      where: { workspaceId_name: { workspaceId, name } },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException("Secret not found");
    return existing;
  }

  /**
   * Internal: load all secrets for a workspace as a name→value map.
   * Used by the template materializer — bypasses access checks since
   * materialization runs in a trusted context.
   */
  async loadForMaterialization(workspaceId: string): Promise<Record<string, string>> {
    const rows = await this.prisma.client.workspaceSecret.findMany({
      where: { workspaceId },
      select: { name: true, value: true },
    });
    return Object.fromEntries(rows.map((row) => [row.name, row.value]));
  }
}
