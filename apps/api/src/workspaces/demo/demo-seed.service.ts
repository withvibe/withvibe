import { Injectable } from "@nestjs/common";
import { QaBrowserMode } from "@withvibe/db";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { PrismaService } from "../../prisma/prisma.service";
import { DemoModeService } from "../../common/demo-mode.service";
import { ReposService } from "../../repos/repos.service";
import { DEMO_TEMPLATE_SPECS, specForRepoUrl, type DemoTemplateSpec } from "./demo-templates";

/**
 * Seeds demo repos + their env templates into a freshly created workspace.
 *
 * Which repos get seeded comes from DEMO_TEMPLATE_REPOS (comma-separated).
 * In demo mode the aquarium template MUST be seeded (it's the only env a
 * visitor can spin up), so it is the fallback when the operator hasn't set
 * the variable. Failures are logged and skipped — a broken demo seed must
 * never block workspace creation.
 */
@Injectable()
export class DemoSeedService {
  /** Read once at composition time — operators restart to change it. */
  private readonly configuredRepoUrls = parseRepoUrls(process.env.DEMO_TEMPLATE_REPOS);

  constructor(
    @InjectPinoLogger(DemoSeedService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly demo: DemoModeService,
    private readonly repos: ReposService
  ) {}

  async seedWorkspace(userId: string, workspaceId: string): Promise<void> {
    for (const url of this.repoUrlsToSeed()) {
      await this.seedRepo(userId, workspaceId, url);
    }
  }

  private repoUrlsToSeed(): string[] {
    if (this.configuredRepoUrls.length > 0) return this.configuredRepoUrls;
    if (this.demo.enabled) return [DEMO_TEMPLATE_SPECS[0]!.matchRepoUrl];
    return [];
  }

  private async seedRepo(userId: string, workspaceId: string, url: string): Promise<void> {
    try {
      const { id: repoId } = await this.repos.add(userId, workspaceId, url);
      const spec = specForRepoUrl(url);
      if (spec) await this.ensureTemplate(workspaceId, repoId, spec);
    } catch (err) {
      this.logger.warn(`demo seed failed for ${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async ensureTemplate(workspaceId: string, repoId: string, spec: DemoTemplateSpec): Promise<void> {
    const existing = await this.prisma.client.envTemplate.findUnique({
      where: { workspaceId_slug: { workspaceId, slug: spec.slug } },
      select: { id: true },
    });
    if (existing) return;

    await this.prisma.client.envTemplate.create({
      data: {
        workspaceId,
        slug: spec.slug,
        name: spec.name,
        description: spec.description,
        composeFile: spec.composeFile,
        variables: [],
        routingMode: spec.routingMode,
        routingBaseDomain: spec.routingBaseDomain,
        qaBrowserMode: QaBrowserMode.sidecar,
        services: spec.services,
        repos: {
          create: [{ repoId, baseBranch: null }],
        },
      },
    });
    this.logger.info(`Demo template seeded: ${spec.slug} (workspace=${workspaceId})`);
  }
}

function parseRepoUrls(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
}
