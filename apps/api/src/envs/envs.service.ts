import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type EnvStatus, type ChatEngine, type QaBrowserMode } from "@withvibe/db";
import type { CreateEnvDto, UpdateEnvDto } from "./dto/env.dto";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { DemoModeService } from "../common/demo-mode.service";
import { EnvSpecService } from "../env-spec/env-spec.service";
import { EnvCloneService } from "../env-clones/env-clone.service";
import { EnvComputeService } from "../compute/env-compute.service";
import { PortAllocatorService } from "../ports/port-allocator.service";
import { StorageService } from "../storage/storage.service";
import { ActiveRunsService } from "../chat/active-runs.service";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { assertComposeOrBadRequest } from "./compose-guard";
import { EnvCreationService } from "./env-creation.service";
import { EnvQueryService } from "./env-query.service";
import { EnvExportService } from "./env-export.service";

export {
  ENV_ASSETS_SUBDIR,
  MAX_ENV_ASSET_FILES,
  MAX_ENV_ASSET_PATH_LENGTH,
  MAX_ENV_ASSET_FILE_BYTES,
  MAX_ENV_ASSETS_TOTAL_BYTES,
  normalizeAssetPath,
  type EnvAssetMeta,
} from "./env-asset-limits";

type RepoBaseInput = { id: string; baseBranch: string | null };

/**
 * Facade + lifecycle. Creation, queries, and exports live in their own
 * services (env-creation / env-query / env-export); update and delete —
 * the in-place lifecycle of an existing env — live here. External callers
 * keep one entry point.
 */
@Injectable()
export class EnvsService {
  constructor(
    @InjectPinoLogger(EnvsService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService,
    private readonly demo: DemoModeService,
    private readonly envSpec: EnvSpecService,
    private readonly envClones: EnvCloneService,
    private readonly compute: EnvComputeService,
    private readonly portAllocator: PortAllocatorService,
    private readonly storage: StorageService,
    private readonly activeRuns: ActiveRunsService,
    private readonly creation: EnvCreationService,
    private readonly query: EnvQueryService,
    private readonly exporter: EnvExportService
  ) {}

  create(userId: string, workspaceId: string, dto: CreateEnvDto) {
    return this.creation.create(userId, workspaceId, dto);
  }

  list(userId: string, workspaceId: string) {
    return this.query.list(userId, workspaceId);
  }

  detail(userId: string, workspaceId: string, envId: string) {
    return this.query.detail(userId, workspaceId, envId);
  }

  localBundle(userId: string, envId: string) {
    return this.exporter.localBundle(userId, envId);
  }

  exportReadiness(userId: string, envId: string) {
    return this.exporter.exportReadiness(userId, envId);
  }

  async update(userId: string, workspaceId: string, envId: string, dto: UpdateEnvDto) {
    await this.access.member(userId, workspaceId);
    const existing = await this.prisma.client.env.findUnique({
      where: { id: envId },
    });
    if (!existing || existing.workspaceId !== workspaceId || existing.deletedAt) {
      throw new NotFoundException("Env not found");
    }

    // Demo mode: block compose edits so a visitor can't swap the aquarium's
    // compose for arbitrary content after creation. Other edits (title,
    // description, status) remain allowed.
    if (this.demo.enabled && dto.composeFile !== undefined) {
      throw new ForbiddenException("Editing the environment compose is disabled in demo mode");
    }

    const data: {
      title?: string;
      description?: string | null;
      status?: EnvStatus;
      composeFile?: string | null;
      chatEngine?: ChatEngine;
      qaBrowserMode?: QaBrowserMode;
      modelChoice?: string | null;
      sandboxBypass?: boolean | null;
      serviceSpec?: object | typeof Prisma.DbNull;
      specSecrets?: object | typeof Prisma.DbNull;
    } = {};
    if (dto.title !== undefined) data.title = dto.title;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.status !== undefined) data.status = dto.status;
    // Editing the spec recompiles it into composeFile. Existing credentials
    // are carried through: the database container was initialized with the old
    // password, so rotating it on an edit would look exactly like data loss.
    if (dto.serviceSpec !== undefined) {
      if (dto.composeFile !== undefined) {
        throw new BadRequestException("Edit either the service spec or the compose file, not both");
      }
      if (dto.serviceSpec === null) {
        data.serviceSpec = Prisma.DbNull;
        data.specSecrets = Prisma.DbNull;
      } else {
        const spec = this.envSpec.parse(dto.serviceSpec);
        const compiled = this.envSpec.compile({
          spec,
          target: existing.computeTarget,
          existingSecrets: this.envSpec.asSecrets(existing.specSecrets),
        });
        assertComposeOrBadRequest(compiled.composeYaml);
        data.serviceSpec = spec as unknown as object;
        data.specSecrets = compiled.secrets as unknown as object;
        data.composeFile = compiled.composeYaml;
      }
    } else if (dto.composeFile === null) {
      data.composeFile = null;
      // Hand-editing the compose detaches it from the spec that generated it;
      // keeping the spec would make the UI show something that is no longer
      // what runs.
      if (existing.serviceSpec !== null) {
        data.serviceSpec = Prisma.DbNull;
        data.specSecrets = Prisma.DbNull;
      }
    } else if (typeof dto.composeFile === "string") {
      data.composeFile = dto.composeFile.trim() ? dto.composeFile : null;
      if (typeof data.composeFile === "string") assertComposeOrBadRequest(data.composeFile);
      if (existing.serviceSpec !== null) {
        data.serviceSpec = Prisma.DbNull;
        data.specSecrets = Prisma.DbNull;
      }
    }
    if (dto.chatEngine !== undefined) data.chatEngine = dto.chatEngine;
    if (dto.qaBrowserMode !== undefined) data.qaBrowserMode = dto.qaBrowserMode;
    if (dto.modelChoice !== undefined) data.modelChoice = dto.modelChoice;
    if (dto.sandboxBypass !== undefined) data.sandboxBypass = dto.sandboxBypass;

    const reposChanged = dto.repos !== undefined;
    const repos: RepoBaseInput[] = dto.repos ?? [];

    if (reposChanged && repos.length > 0) {
      const count = await this.prisma.client.repo.count({
        where: { id: { in: repos.map((r) => r.id) }, workspaceId },
      });
      if (count !== repos.length) {
        throw new BadRequestException("Some repos do not belong to this workspace");
      }
    }

    // Diff existing vs desired outside the transaction so we can schedule
    // env-clone work on just the changed rows, preserving existing ones.
    const existingEnvRepos = reposChanged
      ? await this.prisma.client.envRepo.findMany({
          where: { envId },
          select: { id: true, repoId: true },
        })
      : [];
    const existingByRepoId = new Map(existingEnvRepos.map((er) => [er.repoId, er.id]));
    const desiredRepoIds = new Set(repos.map((r) => r.id));
    const toRemove = existingEnvRepos.filter((er) => !desiredRepoIds.has(er.repoId));
    const toAdd = repos.filter((r) => !existingByRepoId.has(r.id));

    const addedEnvRepoIds: string[] = [];
    const changedFields = Object.keys(data);
    this.logger.info(
      `Updating env ${envId}: fields=[${changedFields.join(", ") || "none"}]` +
        (reposChanged ? ` repos: +${toAdd.length} -${toRemove.length}` : "")
    );

    await this.prisma.client.$transaction(async (tx) => {
      if (Object.keys(data).length > 0) {
        await tx.env.update({ where: { id: envId }, data });
      }
      if (reposChanged) {
        if (toRemove.length > 0) {
          await tx.envRepo.deleteMany({
            where: { id: { in: toRemove.map((er) => er.id) } },
          });
        }
        for (const r of toAdd) {
          const created = await tx.envRepo.create({
            data: { envId, repoId: r.id, baseBranch: r.baseBranch },
            select: { id: true },
          });
          addedEnvRepoIds.push(created.id);
        }
      }
    });

    // Keep the durable custom compose in sync with DB changes so the agent
    // sees the edit without waiting for start.
    if (data.composeFile !== undefined) {
      try {
        if (data.composeFile === null) {
          await this.storage.deleteCompose(workspaceId, envId);
        } else if (typeof data.composeFile === "string") {
          await this.storage.writeCompose(workspaceId, envId, data.composeFile);
        }
      } catch (err) {
        this.logger.error(`Failed to sync custom compose for env ${envId}: ${err}`);
      }
    }

    // Fire-and-forget by design (the PATCH response shouldn't wait on clone
    // IO) — but failures must land in the logs, not vanish: a missed teardown
    // leaks a clone dir, a missed setup leaves the repo absent in the env.
    for (const er of toRemove) {
      void this.envClones.removeEnvClone(er.id).catch((err) => {
        this.logger.warn(
          `removeEnvClone(${er.id}) after repo detach failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
        );
      });
    }
    for (const envRepoId of addedEnvRepoIds) {
      void this.envClones.ensureEnvClone(envRepoId).catch((err) => {
        this.logger.warn(
          `ensureEnvClone(${envRepoId}) after repo attach failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
        );
      });
    }

    return { ok: true };
  }

  async delete(userId: string, workspaceId: string, envId: string, options: { deleteRemoteBranch?: boolean } = {}) {
    const member = await this.access.member(userId, workspaceId);
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
    });
    if (!env || env.workspaceId !== workspaceId || env.deletedAt) {
      throw new NotFoundException("Env not found");
    }

    const canDelete = member.role === "admin" || env.createdById === userId;
    if (!canDelete) {
      throw new ForbiddenException("Only the creator or a workspace admin can delete this env");
    }

    this.logger.info(
      `Deleting env ${envId} ("${env.title}") by user ${userId}` +
        (options.deleteRemoteBranch ? " [+remote branch delete]" : "")
    );

    // Step 1 (synchronous): abort any in-flight agent turn for this env so a
    // mid-build orchestrator stops writing into the clone path before we
    // start tearing it down. The abort signal propagates to the SDK / runner
    // child process within a few hundred ms; we don't block on the run
    // settling here — the soft delete below is authoritative regardless.
    const aborted = this.activeRuns.abortAllForEnv(envId);
    if (aborted > 0) {
      // Give the AbortControllers a moment to propagate to file writes so
      // they don't race the clone removal below. 250ms is plenty for the
      // SDK to break out of its async iterator on the next tick.
      await new Promise((r) => setTimeout(r, 250));
    }

    await this.prisma.client.env.update({
      where: { id: envId },
      data: { deletedAt: new Date() },
    });

    this.logger.info(`Env ${envId} soft-deleted; stopping container + tearing down env clones`);

    // Stop running container, then tear down env clones. Fire-and-forget —
    // the soft delete is the authoritative signal to the UI. Port rows are
    // released after stop so the host ports stay reserved until compose has
    // actually released them on the network side.
    void (async () => {
      try {
        // purgeVolumes: this is a delete, not a stop — the env's named
        // volumes (db data, caches, node_modules) go with it. Nothing else
        // ever removes them, so skipping this leaks them permanently.
        const driver = await this.compute.driverFor(envId);
        await driver.stopEnvironment(envId, { purgeVolumes: true });
      } catch {
        // already logged by the compute driver
      }
      try {
        await this.portAllocator.releaseForEnv(envId);
      } catch (err) {
        this.logger.error(`Failed to release ports for env ${envId}: ${err}`);
      }
    })();
    void this.envClones
      .removeEnvClones(envId, {
        deleteRemoteBranch: options.deleteRemoteBranch === true,
      })
      .catch((err) => this.logger.error(`Failed to tear down env clones for ${envId}: ${err}`));
    void this.storage
      .deleteEnv(env.workspaceId, envId)
      .catch((err) => this.logger.error(`Failed to drop storage for env ${envId}: ${err}`));
    return { ok: true };
  }
}
