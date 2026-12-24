import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { StorageService } from "../storage/storage.service";
import { RoutingMode, QaBrowserMode } from "@withvibe/db";
import type { CreateTemplateDto, UpdateTemplateDto } from "./dto/template.dto";
import { defaultRoutingBaseDomain } from "../common/routing-base-domain";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";

type AssetInput = { path: string; content: string; isTemplate?: boolean };
type RepoInput = { id: string; baseBranch: string | null };

@Injectable()
export class TemplatesService {
  constructor(
    @InjectPinoLogger(TemplatesService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService,
    private readonly storage: StorageService
  ) {}

  /**
   * Mirror a template's compose + assets into the workspace's configured
   * storage (S3 or local). Failures are logged, never fatal — DB is the
   * source of truth. The mirror is for visibility / out-of-band use, not
   * read-back during materialization.
   */
  private async mirrorTemplateToStorage(
    workspaceId: string,
    templateId: string,
    args: {
      composeFile?: string | null;
      assets?: AssetInput[] | null;
    }
  ): Promise<void> {
    try {
      // Drop the prior tree first so removed assets don't linger.
      await this.storage.deleteTemplate(workspaceId, templateId);
      if (args.composeFile && args.composeFile.trim()) {
        await this.storage.writeTemplateFile(workspaceId, templateId, "docker-compose.yml", args.composeFile);
      }
      for (const a of args.assets ?? []) {
        await this.storage.writeTemplateFile(workspaceId, templateId, a.path, a.content);
      }
    } catch (err) {
      this.logger.error(`Template ${templateId} storage mirror failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  async list(userId: string, workspaceId: string) {
    await this.access.member(userId, workspaceId);
    const rows = await this.prisma.client.envTemplate.findMany({
      where: { workspaceId },
      select: {
        id: true,
        slug: true,
        name: true,
        description: true,
        variables: true,
        routingMode: true,
        routingBaseDomain: true,
        qaBrowserMode: true,
        createdAt: true,
        updatedAt: true,
        repos: {
          select: {
            repoId: true,
            baseBranch: true,
            repo: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    return rows;
  }

  async detail(userId: string, workspaceId: string, templateId: string) {
    await this.access.member(userId, workspaceId);
    const tpl = await this.prisma.client.envTemplate.findUnique({
      where: { id: templateId },
      include: {
        assets: {
          select: {
            id: true,
            path: true,
            content: true,
            isTemplate: true,
            updatedAt: true,
          },
          orderBy: { path: "asc" },
        },
        repos: {
          select: {
            repoId: true,
            baseBranch: true,
            repo: { select: { id: true, name: true } },
          },
        },
      },
    });
    if (!tpl || tpl.workspaceId !== workspaceId) {
      throw new NotFoundException("Template not found");
    }
    return tpl;
  }

  async create(userId: string, workspaceId: string, dto: CreateTemplateDto) {
    // Only admins may author templates — they ship secrets and infra assumptions.
    await this.access.admin(userId, workspaceId);

    const existing = await this.prisma.client.envTemplate.findUnique({
      where: { workspaceId_slug: { workspaceId, slug: dto.slug } },
      select: { id: true },
    });
    if (existing) {
      throw new BadRequestException(`Template slug "${dto.slug}" already exists`);
    }

    const repos = dto.repos ?? [];
    if (repos.length > 0) {
      await this.assertReposInWorkspace(workspaceId, repos);
    }

    const composeFile = dto.composeFile ?? "";
    const assets = dto.assets ?? [];
    const tpl = await this.prisma.client.envTemplate.create({
      data: {
        workspaceId,
        slug: dto.slug,
        name: dto.name,
        description: dto.description ?? null,
        composeFile,
        variables: (dto.variables ?? []) as unknown as object,
        routingMode: dto.routingMode ?? RoutingMode.port,
        routingBaseDomain: this.routingBaseDomainFor(dto) ?? null,
        qaBrowserMode: dto.qaBrowserMode ?? QaBrowserMode.sidecar,
        agentInstructions: dto.agentInstructions ?? null,
        services: (dto.services ?? []) as unknown as object,
        assets: {
          create: assets.map((a) => ({
            path: a.path,
            content: a.content,
            isTemplate: a.isTemplate,
          })),
        },
        repos: {
          create: repos.map((r) => ({
            repoId: r.id,
            baseBranch: r.baseBranch,
          })),
        },
      },
      select: { id: true },
    });
    this.logger.info(`Template created: ${tpl.id} (slug=${dto.slug}, workspace=${workspaceId})`);
    await this.mirrorTemplateToStorage(workspaceId, tpl.id, { composeFile, assets });
    return tpl;
  }

  /**
   * If subdomain mode is set without an explicit base domain, default to the
   * install's routing domain so a template authored on a deployed server
   * doesn't hand out dead *.localhost env URLs.
   */
  private routingBaseDomainFor(dto: UpdateTemplateDto): string | null | undefined {
    if (dto.routingBaseDomain !== undefined) return dto.routingBaseDomain;
    if (dto.routingMode === RoutingMode.subdomain) return defaultRoutingBaseDomain();
    return undefined;
  }

  async update(userId: string, workspaceId: string, templateId: string, dto: UpdateTemplateDto) {
    await this.access.admin(userId, workspaceId);
    const existing = await this.prisma.client.envTemplate.findUnique({
      where: { id: templateId },
      select: { id: true, workspaceId: true, slug: true },
    });
    if (!existing || existing.workspaceId !== workspaceId) {
      throw new NotFoundException("Template not found");
    }
    const parsed = dto;

    if (parsed.slug !== undefined && parsed.slug !== existing.slug) {
      const clash = await this.prisma.client.envTemplate.findUnique({
        where: { workspaceId_slug: { workspaceId, slug: parsed.slug } },
        select: { id: true },
      });
      if (clash) throw new BadRequestException(`Slug "${parsed.slug}" already exists`);
    }

    if (parsed.repos && parsed.repos.length > 0) {
      await this.assertReposInWorkspace(workspaceId, parsed.repos);
    }

    await this.prisma.client.$transaction(async (tx) => {
      const data: Record<string, unknown> = {};
      if (parsed.slug !== undefined) data.slug = parsed.slug;
      if (parsed.name !== undefined) data.name = parsed.name;
      if (parsed.description !== undefined) data.description = parsed.description;
      if (parsed.composeFile !== undefined) data.composeFile = parsed.composeFile;
      if (parsed.variables !== undefined) data.variables = parsed.variables;
      if (parsed.routingMode !== undefined) data.routingMode = parsed.routingMode;
      const routingBaseDomain = this.routingBaseDomainFor(parsed);
      if (routingBaseDomain !== undefined) data.routingBaseDomain = routingBaseDomain;
      if (parsed.qaBrowserMode !== undefined) data.qaBrowserMode = parsed.qaBrowserMode;
      if (parsed.agentInstructions !== undefined) data.agentInstructions = parsed.agentInstructions;
      if (parsed.services !== undefined) data.services = parsed.services;
      if (Object.keys(data).length > 0) {
        await tx.envTemplate.update({ where: { id: templateId }, data });
      }
      // Simple strategy: if assets provided, replace the whole set. Templates
      // are small and editing through this API is an admin-only batch op.
      if (parsed.assets !== undefined) {
        await tx.envTemplateAsset.deleteMany({ where: { templateId } });
        if (parsed.assets.length > 0) {
          await tx.envTemplateAsset.createMany({
            data: parsed.assets.map((a) => ({
              templateId,
              path: a.path,
              content: a.content,
              isTemplate: a.isTemplate,
            })),
          });
        }
      }
      if (parsed.repos !== undefined) {
        await tx.envTemplateRepo.deleteMany({ where: { templateId } });
        if (parsed.repos.length > 0) {
          await tx.envTemplateRepo.createMany({
            data: parsed.repos.map((r) => ({
              templateId,
              repoId: r.id,
              baseBranch: r.baseBranch,
            })),
          });
        }
      }
    });

    // Mirror after the txn commits — storage writes shouldn't take part in
    // the DB transaction. Re-read the canonical state to avoid drift if the
    // request only touched a subset of fields.
    if (parsed.composeFile !== undefined || parsed.assets !== undefined) {
      const fresh = await this.prisma.client.envTemplate.findUnique({
        where: { id: templateId },
        select: {
          composeFile: true,
          assets: { select: { path: true, content: true, isTemplate: true } },
        },
      });
      if (fresh) {
        await this.mirrorTemplateToStorage(workspaceId, templateId, {
          composeFile: fresh.composeFile,
          assets: fresh.assets.map((a) => ({
            path: a.path,
            content: a.content,
            isTemplate: a.isTemplate,
          })),
        });
      }
    }
    return { ok: true };
  }

  private async assertReposInWorkspace(workspaceId: string, repos: RepoInput[]) {
    const ids = repos.map((r) => r.id);
    const found = await this.prisma.client.repo.findMany({
      where: { workspaceId, id: { in: ids } },
      select: { id: true },
    });
    if (found.length !== ids.length) {
      throw new BadRequestException("One or more repos not found in workspace");
    }
  }

  async delete(userId: string, workspaceId: string, templateId: string) {
    await this.access.admin(userId, workspaceId);
    const existing = await this.prisma.client.envTemplate.findUnique({
      where: { id: templateId },
      select: { id: true, workspaceId: true },
    });
    if (!existing || existing.workspaceId !== workspaceId) {
      throw new NotFoundException("Template not found");
    }
    await this.prisma.client.envTemplate.delete({ where: { id: templateId } });
    await this.storage
      .deleteTemplate(workspaceId, templateId)
      .catch((err) => this.logger.error(`Failed to drop template ${templateId} from storage: ${err}`));
    return { ok: true };
  }
}
