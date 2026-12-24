import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { StorageMode, type ComputeTarget } from "@withvibe/db";
import type { UpdateStorageDto } from "./dto/storage.dto";
import type { UpdateIntegrationsDto } from "./dto/workspace.dto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { verifyAnthropicKey, AnthropicKeyError } from "../common/anthropic-key";
import { DemoModeService } from "../common/demo-mode.service";
import { AgentSeedService } from "../agents/agent-seed.service";
import { EnvCloneService } from "../env-clones/env-clone.service";
import { StorageService } from "../storage/storage.service";
import { DemoSeedService } from "./demo/demo-seed.service";
import { SlackService } from "../slack/slack.service";
import { DEFAULT_MODEL } from "../chat/models";
import { SlackSocketService } from "../slack/slack-socket.service";
import { getAppVersion } from "../common/version";

export type CreateWorkspaceInput = {
  name: string;
  description?: string | null;
};

/** Prisma patch assembled from an UpdateIntegrationsDto — only touched fields appear. */
type IntegrationsPatch = Partial<{
  anthropicApiKey: string | null;
  githubToken: string | null;
  slackBotToken: string | null;
  slackAppToken: string | null;
  slackTeamId: string | null;
  slackTeamName: string | null;
  slackEngineeringChannel: string | null;
  allowDirectMerge: boolean;
  debugMode: boolean;
  defaultModel: string;
  sandboxBypass: boolean | null;
  defaultComputeTarget: ComputeTarget;
}>;

/**
 * Accept what people actually paste. A channel ID (`C0123ABCD`) is passed
 * through untouched — Slack's API takes either — while a name gets its `#`
 * back, because the agent drops the value straight into prompt text and
 * `engineering` reads as a word rather than a channel.
 */
function normalizeChannel(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^[CGD][A-Z0-9]{6,}$/.test(trimmed)) return trimmed;
  return trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
}

function slackTokensTouched(dto: UpdateIntegrationsDto): boolean {
  return dto.slackBotToken !== undefined || dto.slackAppToken !== undefined;
}

@Injectable()
export class WorkspacesService {
  constructor(
    @InjectPinoLogger(WorkspacesService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService,
    private readonly demo: DemoModeService,
    private readonly agentSeed: AgentSeedService,
    private readonly envClones: EnvCloneService,
    private readonly storage: StorageService,
    private readonly demoSeed: DemoSeedService,
    private readonly slack: SlackService,
    private readonly slackSockets: SlackSocketService
  ) {}

  async create(userId: string, input: CreateWorkspaceInput) {
    // Demo mode: one workspace per visitor. The auto-provisioner calls this
    // for the first (membership count 0); any later attempt — direct API call
    // or stray UI — is rejected so a single account can't spin up unbounded
    // demo workspaces.
    if (this.demo.enabled) {
      const existing = await this.prisma.client.workspaceMember.count({
        where: { userId },
      });
      if (existing > 0) {
        throw new ForbiddenException("Creating additional workspaces is disabled in demo mode");
      }
    }

    const workspace = await this.prisma.client.workspace.create({
      data: {
        name: input.name,
        description: input.description ?? null,
        // Default new workspaces to a concrete model rather than the schema's
        // "auto" (which per-turn routes and can escalate to Opus). A concrete
        // id makes the model-router short-circuit, so every session in the
        // workspace uses DEFAULT_MODEL unless an admin changes it in Settings.
        defaultModel: DEFAULT_MODEL,
        members: {
          create: {
            userId,
            role: "admin",
          },
        },
      },
    });
    await this.agentSeed.ensureDevOpsAgent(workspace.id);
    await this.agentSeed.ensureQaAgent(workspace.id);
    await this.agentSeed.ensureSecurityAgent(workspace.id);

    await this.demoSeed.seedWorkspace(userId, workspace.id);

    return { id: workspace.id };
  }

  /**
   * List the workspaces this user is a member of, ordered by most-recently
   * joined. Soft-deleted workspaces are filtered out.
   */
  async listForUser(userId: string) {
    const memberships = await this.prisma.client.workspaceMember.findMany({
      where: { userId },
      include: {
        workspace: {
          select: { id: true, name: true, deletedAt: true },
        },
      },
      orderBy: { joinedAt: "desc" },
    });
    const user = await this.prisma.client.user.findUnique({
      where: { id: userId },
      select: { defaultWorkspaceId: true },
    });
    return {
      defaultWorkspaceId: user?.defaultWorkspaceId ?? null,
      memberships: memberships
        .filter((m) => !m.workspace.deletedAt)
        .map((m) => ({
          workspaceId: m.workspaceId,
          role: m.role,
          joinedAt: m.joinedAt,
          workspace: { id: m.workspace.id, name: m.workspace.name },
        })),
    };
  }

  /**
   * Server-side bootstrap data for the workspace shell. Replaces the
   * direct Prisma calls the web `WorkspaceLayout` used to make.
   */
  async bootstrap(userId: string, workspaceId: string) {
    const member = await this.access.member(userId, workspaceId);
    const workspace = await this.prisma.client.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        id: true,
        name: true,
        deletedAt: true,
        anthropicApiKey: true,
        githubToken: true,
      },
    });
    if (!workspace || workspace.deletedAt) {
      throw new NotFoundException("Workspace not found");
    }

    const [allMemberships, currentUser] = await Promise.all([
      this.prisma.client.workspaceMember.findMany({
        where: { userId },
        include: {
          workspace: { select: { id: true, name: true, deletedAt: true } },
        },
        orderBy: { joinedAt: "desc" },
      }),
      this.prisma.client.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          name: true,
          email: true,
          defaultWorkspaceId: true,
        },
      }),
    ]);

    // Deployment admin is derived from workspace memberships.
    const isDeploymentAdmin = allMemberships.some((m) => m.role === "admin");

    return {
      version: await getAppVersion(),
      workspace: { id: workspace.id, name: workspace.name },
      role: member.role,
      user: {
        id: currentUser?.id ?? userId,
        name: currentUser?.name ?? null,
        email: currentUser?.email ?? "",
        isDeploymentAdmin,
      },
      workspaces: allMemberships
        .filter((m) => !m.workspace.deletedAt)
        .map((m) => ({ id: m.workspace.id, name: m.workspace.name })),
      defaultWorkspaceId: currentUser?.defaultWorkspaceId ?? null,
      demoMode: this.demo.enabled,
      integrations: {
        anthropic: Boolean(workspace.anthropicApiKey || process.env.ANTHROPIC_API_KEY),
        github: Boolean(workspace.githubToken || process.env.GITHUB_TOKEN),
      },
    };
  }

  async detail(userId: string, workspaceId: string) {
    const member = await this.access.member(userId, workspaceId);
    const workspace = await this.prisma.client.workspace.findUnique({
      where: { id: workspaceId },
      include: {
        _count: { select: { members: true, envs: true, repos: true } },
      },
    });
    if (!workspace || workspace.deletedAt) {
      throw new NotFoundException("Workspace not found");
    }

    return {
      id: workspace.id,
      name: workspace.name,
      description: workspace.description,
      memberCount: workspace._count.members,
      envCount: workspace._count.envs,
      repoCount: workspace._count.repos,
      role: member.role,
      anthropicConnected: Boolean(workspace.anthropicApiKey || process.env.ANTHROPIC_API_KEY),
      githubConnected: Boolean(workspace.githubToken || process.env.GITHUB_TOKEN),
      anthropicWorkspaceSet: Boolean(workspace.anthropicApiKey),
      githubWorkspaceSet: Boolean(workspace.githubToken),
    };
  }

  async getIntegrations(userId: string, workspaceId: string) {
    await this.access.member(userId, workspaceId);
    const workspace = await this.prisma.client.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        anthropicApiKey: true,
        githubToken: true,
        slackBotToken: true,
        slackAppToken: true,
        slackTeamName: true,
        slackEngineeringChannel: true,
        allowDirectMerge: true,
        debugMode: true,
        defaultModel: true,
        sandboxBypass: true,
        defaultComputeTarget: true,
      },
    });
    const envAnthropic = Boolean(process.env.ANTHROPIC_API_KEY);
    const envGithub = Boolean(process.env.GITHUB_TOKEN);
    const slackBotSet = Boolean(workspace?.slackBotToken);
    const slackAppSet = Boolean(workspace?.slackAppToken);
    return {
      anthropic: {
        workspaceSet: Boolean(workspace?.anthropicApiKey),
        envFallback: envAnthropic,
        connected: Boolean(workspace?.anthropicApiKey) || envAnthropic,
      },
      github: {
        workspaceSet: Boolean(workspace?.githubToken),
        envFallback: envGithub,
        connected: Boolean(workspace?.githubToken) || envGithub,
      },
      slack: {
        workspaceSet: slackBotSet,
        connected: slackBotSet,
        teamName: workspace?.slackTeamName ?? null,
        appTokenSet: slackAppSet,
        // Two-way ask/answer needs BOTH tokens — bot for posting, app for
        // Socket Mode event delivery.
        twoWayEnabled: slackBotSet && slackAppSet,
        engineeringChannel: workspace?.slackEngineeringChannel ?? null,
      },
      allowDirectMerge: Boolean(workspace?.allowDirectMerge),
      debugMode: Boolean(workspace?.debugMode),
      defaultModel: workspace?.defaultModel ?? "auto",
      // null = inherit the deployment IS_SANDBOX default (tri-state).
      sandboxBypass: workspace?.sandboxBypass ?? null,
      defaultComputeTarget: workspace?.defaultComputeTarget ?? "local",
    };
  }

  async updateIntegrations(userId: string, workspaceId: string, dto: UpdateIntegrationsDto) {
    await this.access.admin(userId, workspaceId);
    this.assertAnthropicKeyEditable(dto);

    const patch: IntegrationsPatch = {};
    if (dto.githubToken !== undefined) patch.githubToken = dto.githubToken;
    if (dto.allowDirectMerge !== undefined) patch.allowDirectMerge = dto.allowDirectMerge;
    if (dto.debugMode !== undefined) patch.debugMode = dto.debugMode;
    if (dto.defaultModel !== undefined) patch.defaultModel = dto.defaultModel;
    if (dto.sandboxBypass !== undefined) patch.sandboxBypass = dto.sandboxBypass;
    if (dto.defaultComputeTarget !== undefined) patch.defaultComputeTarget = dto.defaultComputeTarget;
    Object.assign(patch, await this.anthropicKeyPatch(dto.anthropicApiKey));
    Object.assign(patch, await this.slackBotTokenPatch(dto.slackBotToken));
    Object.assign(patch, await this.slackAppTokenPatch(dto.slackAppToken));
    if (dto.slackEngineeringChannel !== undefined) {
      patch.slackEngineeringChannel = normalizeChannel(dto.slackEngineeringChannel);
    }

    await this.prisma.client.workspace.update({
      where: { id: workspaceId },
      data: patch,
    });

    if (slackTokensTouched(dto)) this.refreshSlackSockets(workspaceId);
    return { ok: true };
  }

  /**
   * Demo mode: the operator supplies the Anthropic key at install time via
   * the deployment-wide ANTHROPIC_API_KEY; public visitors must not be able
   * to change (or replace) it from their workspace settings.
   */
  private assertAnthropicKeyEditable(dto: UpdateIntegrationsDto): void {
    if (!this.demo.enabled) return;
    if (dto.anthropicApiKey === undefined) return;
    throw new ForbiddenException("Changing the Anthropic API key is disabled in demo mode");
  }

  /**
   * Checked against Anthropic before storing, for the same reason the Slack
   * token is: a key that will not work should fail here, where someone is
   * looking at the field they just filled in, rather than as "AI request
   * failed" in a chat — which names neither the key nor which of the three
   * (user, workspace, deployment) was actually in play.
   */
  private async anthropicKeyPatch(key: string | null | undefined): Promise<IntegrationsPatch> {
    if (key === undefined) return {};
    if (key === null) return { anthropicApiKey: null };
    try {
      await verifyAnthropicKey(key);
    } catch (err) {
      throw new BadRequestException(err instanceof AnthropicKeyError ? err.message : String(err));
    }
    return { anthropicApiKey: key };
  }

  /**
   * Slack bot token: validated against Slack before storing — a bad token
   * should fail loudly at save time, not at first agent use. On disconnect
   * (null), also clear the cached team metadata so the UI doesn't show a
   * stale team name.
   */
  private async slackBotTokenPatch(token: string | null | undefined): Promise<IntegrationsPatch> {
    if (token === undefined) return {};
    if (token === null) return { slackBotToken: null, slackTeamId: null, slackTeamName: null };
    const team = await this.slack.testToken(token).catch((err) => {
      throw new BadRequestException(err instanceof Error ? err.message : "Invalid Slack bot token");
    });
    return { slackBotToken: token, slackTeamId: team.teamId, slackTeamName: team.teamName };
  }

  /**
   * Slack app-level token: same posture as the bot token. Validated by opening
   * (and immediately discarding) a Socket Mode connection — confirms the token
   * has the `connections:write` scope without committing to a live listener
   * here. The live socket is owned by SlackSocketService and gets refreshed by
   * refreshSlackSockets().
   */
  private async slackAppTokenPatch(token: string | null | undefined): Promise<IntegrationsPatch> {
    if (token === undefined) return {};
    if (token === null) return { slackAppToken: null };
    await this.slack.testAppToken(token).catch((err) => {
      throw new BadRequestException(err instanceof Error ? err.message : "Invalid Slack app-level token");
    });
    return { slackAppToken: token };
  }

  /**
   * Sync the live Socket Mode connection set with the new DB state. Fire and
   * forget — admins see the save returning "ok" immediately; if the reconnect
   * fails (e.g. Slack rejects the token at connect time despite passing
   * auth.test) the error lands in server logs and we'll surface it via a
   * status badge in a later pass.
   */
  private refreshSlackSockets(workspaceId: string): void {
    this.slackSockets.reconnectWorkspace(workspaceId).catch((err) => {
      this.logger.warn(
        `Slack socket reconnect failed for ${workspaceId}: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }

  async getStorage(userId: string, workspaceId: string) {
    await this.access.member(userId, workspaceId);
    const workspace = await this.prisma.client.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        storageMode: true,
        storageLocalPath: true,
        storageS3Bucket: true,
        storageS3Region: true,
        storageS3AccessKeyId: true,
        storageS3SecretAccessKey: true,
        storageS3Prefix: true,
      },
    });
    return {
      mode: workspace?.storageMode ?? StorageMode.LOCAL,
      localPath: workspace?.storageLocalPath ?? null,
      s3: {
        bucket: workspace?.storageS3Bucket ?? null,
        region: workspace?.storageS3Region ?? null,
        prefix: workspace?.storageS3Prefix ?? null,
        accessKeyIdSet: Boolean(workspace?.storageS3AccessKeyId),
        secretAccessKeySet: Boolean(workspace?.storageS3SecretAccessKey),
      },
    };
  }

  async updateStorage(userId: string, workspaceId: string, dto: UpdateStorageDto) {
    await this.access.admin(userId, workspaceId);
    const data: Record<string, unknown> = {};

    if (dto.mode !== undefined) data.storageMode = dto.mode;
    if (dto.localPath !== undefined) data.storageLocalPath = dto.localPath;
    if (dto.s3Bucket !== undefined) data.storageS3Bucket = dto.s3Bucket;
    if (dto.s3Region !== undefined) data.storageS3Region = dto.s3Region;
    if (dto.s3Prefix !== undefined) data.storageS3Prefix = dto.s3Prefix;
    if (dto.s3AccessKeyId !== undefined) data.storageS3AccessKeyId = dto.s3AccessKeyId;
    if (dto.s3SecretAccessKey !== undefined) data.storageS3SecretAccessKey = dto.s3SecretAccessKey;

    await this.prisma.client.workspace.update({
      where: { id: workspaceId },
      data,
    });
    return { ok: true };
  }

  /**
   * Copy every active env's compose + assets that currently live in the
   * env clone directory into the configured storage backend. Use after
   * switching `storageMode` so existing envs don't lose their files on the
   * next env-clone wipe.
   *
   * Reads from each env's clone dir on the API host; writes through the
   * StorageService (which respects the new mode). Idempotent — re-running
   * just overwrites.
   */
  async migrateEnvsToConfiguredStorage(userId: string, workspaceId: string) {
    await this.access.admin(userId, workspaceId);
    const envs = await this.prisma.client.env.findMany({
      where: { workspaceId, deletedAt: null },
      select: { id: true, composeFile: true, assetFiles: true },
    });

    const results: { envId: string; copied: number; skipped: number; errors: string[] }[] = [];
    for (const env of envs) {
      const envResult = { envId: env.id, copied: 0, skipped: 0, errors: [] as string[] };
      const envDir = this.envClones.envDir(workspaceId, env.id);
      // Compose: write from DB (source of truth) into storage.
      if (typeof env.composeFile === "string" && env.composeFile.trim()) {
        try {
          await this.storage.writeCompose(workspaceId, env.id, env.composeFile);
          envResult.copied += 1;
        } catch (err) {
          envResult.errors.push(`compose: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Assets: read each one from env clone (where they currently live in
      // default-LOCAL mode) and push through storage.
      const meta = Array.isArray(env.assetFiles) ? env.assetFiles : [];
      for (const item of meta) {
        if (!item || typeof item !== "object") continue;
        const assetPath = (item as { path?: unknown }).path;
        if (typeof assetPath !== "string") continue;
        const src = path.join(envDir, "assets", assetPath);
        try {
          const contents = await fs.readFile(src);
          await this.storage.writeAsset(workspaceId, env.id, assetPath, contents);
          envResult.copied += 1;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            envResult.skipped += 1;
          } else {
            envResult.errors.push(`${assetPath}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      results.push(envResult);
    }
    return { ok: true, envs: results };
  }

  // Round-trips a tiny object through whichever storage the workspace is
  // currently configured for. Returns { ok: true } on success or a structured
  // error so the UI can surface what went wrong.
  async testStorage(userId: string, workspaceId: string) {
    await this.access.admin(userId, workspaceId);
    const workspace = await this.prisma.client.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        storageMode: true,
        storageLocalPath: true,
        storageS3Bucket: true,
        storageS3Region: true,
        storageS3AccessKeyId: true,
        storageS3SecretAccessKey: true,
        storageS3Prefix: true,
      },
    });
    if (!workspace) throw new NotFoundException("Workspace not found");

    const probeName = `.withvibe-storage-probe-${Date.now()}.txt`;
    const probeBody = `withvibe ok ${new Date().toISOString()}`;

    if (workspace.storageMode === StorageMode.LOCAL) {
      const base = workspace.storageLocalPath?.trim();
      if (!base) {
        throw new BadRequestException("Local path is not set");
      }
      const target = path.join(base, probeName);
      try {
        await fs.mkdir(base, { recursive: true });
        await fs.writeFile(target, probeBody, "utf8");
        const read = await fs.readFile(target, "utf8");
        if (read !== probeBody) throw new Error("Read-back mismatch");
        await fs.unlink(target);
        return { ok: true, mode: StorageMode.LOCAL, target: base };
      } catch (err) {
        return {
          ok: false,
          mode: StorageMode.LOCAL,
          target: base,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // S3
    if (
      !workspace.storageS3Bucket ||
      !workspace.storageS3Region ||
      !workspace.storageS3AccessKeyId ||
      !workspace.storageS3SecretAccessKey
    ) {
      throw new BadRequestException("S3 bucket, region, access key, and secret are required");
    }
    const key = (workspace.storageS3Prefix ? workspace.storageS3Prefix.replace(/\/+$/, "") + "/" : "") + probeName;
    const client = new S3Client({
      region: workspace.storageS3Region,
      credentials: {
        accessKeyId: workspace.storageS3AccessKeyId,
        secretAccessKey: workspace.storageS3SecretAccessKey,
      },
    });
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: workspace.storageS3Bucket,
          Key: key,
          Body: probeBody,
          ContentType: "text/plain",
        })
      );
      const got = await client.send(new GetObjectCommand({ Bucket: workspace.storageS3Bucket, Key: key }));
      const read = (await got.Body?.transformToString()) ?? "";
      if (read !== probeBody) throw new Error("Read-back mismatch");
      await client.send(new DeleteObjectCommand({ Bucket: workspace.storageS3Bucket, Key: key }));
      return {
        ok: true,
        mode: StorageMode.S3,
        target: `s3://${workspace.storageS3Bucket}/${key}`,
      };
    } catch (err) {
      return {
        ok: false,
        mode: StorageMode.S3,
        target: `s3://${workspace.storageS3Bucket}/${key}`,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      client.destroy();
    }
  }
}
