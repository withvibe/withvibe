import { readFile } from "fs/promises";
import path from "path";
import type { RegisterTaskDefinitionCommandInput } from "@aws-sdk/client-ecs";
import { PrismaService } from "../../prisma/prisma.service";
import { DockerService } from "../../docker/docker.service";
import { EfsStorageService } from "./efs-storage.service";
import { GitProxyService } from "../../git-proxy/git-proxy.service";
import { SandboxReposService } from "./sandbox-repos.service";
import { FargateExecService, FARGATE_BRIDGE_PORT, fargateApiBaseUrl } from "./fargate-exec.service";
import { translateComposeToTaskDef, ComposeTranslateError } from "./compose-to-taskdef";
import { bindManagedFargateResources } from "./managed-fargate-resources";
import type { ManagedFargateGrant } from "./managed-fargate-admission";
import type { FargateResolvedConnection } from "./fargate-connection-resolver.service";

/**
 * The runner's working directory volume. Declared by the driver rather than by
 * the compose file, so it has to be given persistence explicitly — without
 * that, anything the AI writes (and, once repos clone in-task, the checkout
 * itself) is destroyed every time the env stops, including by the idle timeout.
 */
const WORKSPACE_VOLUME = "withvibe-workspace";

/**
 * The container that clones the env's repositories. It runs to completion and
 * exits; it exists as a container rather than as a command we send into the
 * task because only a container can be depended on — a compose service that
 * mounts a repository must not start until the code is actually there.
 */
const REPO_INIT_CONTAINER = "withvibe-repos";

/** Everything the launch state machine needs from a successful assembly. */
export type AssembledFargateTask = {
  /** Register-ready input: compose services + repo-init + runner containers. */
  taskDefinition: RegisterTaskDefinitionCommandInput;
  /** Container ports per compose service, for Traefik route publishing. */
  servicePorts: Record<string, number[]>;
  /** Whether the repo clone runs inside the task (init container) or must be bootstrapped after start. */
  clonesInTask: boolean;
  /** The bridge's TLS certificate, persisted on the Env row for the exec bridge. */
  bridgeCert: string;
};

export type FargateTaskAssemblyResult =
  | ({ ok: true } & AssembledFargateTask)
  /** The compose file cannot be satisfied on this stack — report and stop, nothing was provisioned. */
  | { ok: false; failureMessage: string };

/**
 * Assembles an env's ECS task definition for the FargateDriver: compose
 * probe/translate, EFS access-point ensure + re-translate, the repo-init
 * container and the runner container, with managed resource binding after
 * each step that can change the task's aggregate shape.
 *
 * Private, stateless internal module of FargateDriver — extracted from
 * `startBg` verbatim so the driver keeps only the launch state machine.
 * Throws the same errors the inlined code threw (ComposeTranslateError and
 * plain Errors); the one user-facing "unsatisfiable compose" case is returned
 * as `{ ok: false }` so the driver can fail the env without throwing.
 */
export class FargateTaskAssembler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly docker: DockerService,
    private readonly efs: EfsStorageService,
    private readonly bridge: FargateExecService,
    private readonly gitProxy: GitProxyService,
    private readonly sandboxRepos: SandboxReposService
  ) {}

  async assemble(input: {
    envId: string;
    workspaceId: string;
    conn: FargateResolvedConnection;
    grant: ManagedFargateGrant | undefined;
    log: (line: string) => void;
  }): Promise<FargateTaskAssemblyResult> {
    const { envId, workspaceId, conn, grant, log } = input;

    log(`[fargate] resolving compose file…\n`);
    const ctx = await this.docker.getEnvironmentCompose(envId);
    if ("error" in ctx) {
      throw new Error(ctx.error);
    }
    const composeYaml = await readFile(ctx.composeFile, "utf-8");
    const dotEnv = await this.readDotEnv(ctx.envDir);

    log(`[fargate] translating compose → ECS task definition…\n`);
    // A compose file written for a local env bind-mounts its repositories
    // from the host. The task clones those same repositories into its
    // workspace, so the translator can resolve such a mount — but only if it
    // knows which names are repositories rather than stray host paths.
    const envRepos = await this.prisma.client.envRepo.findMany({
      where: { envId },
      include: { repo: { select: { name: true } } },
    });
    const repoNames = envRepos.map((er) => er.repo.name);

    // Which named volumes this compose uses — resolved by translating once
    // with no storage, so the access points we create match exactly the
    // volumes that will be mounted.
    const probe = translateComposeToTaskDef({
      composeYaml,
      dotEnv,
      family: this.family(envId),
      logGroupName: conn.logGroupName!,
      region: conn.region!,
      executionRoleArn: conn.taskExecutionRoleArn!,
      taskRoleArn: conn.taskRoleArn!,
      repoNames,
    });
    bindManagedFargateResources(probe.taskDefinition, grant);
    const volumeNames = (probe.taskDefinition.volumes ?? []).map((v) => v.name).filter((n): n is string => !!n);

    // One access point per volume, created on first start and reused after.
    // Without a filesystem (a stack that predates EFS) this stays empty and
    // the volumes remain the scratch space they always were.
    // The runner's /workspace is declared by us, not by the compose file,
    // so it needs its own access point — and it is the one that matters most
    // once repositories are cloned inside the task.
    let workspaceAccessPointId: string | null = null;
    if (conn.fileSystemId) {
      workspaceAccessPointId = await this.efs.ensureAccessPoint(conn, envId, WORKSPACE_VOLUME);
    }

    const volumeAccessPoints: Record<string, string> = {};
    if (conn.fileSystemId && volumeNames.length > 0) {
      log(`[fargate] attaching persistent storage for ${volumeNames.join(", ")}\n`);
      for (const name of volumeNames) {
        const ap = await this.efs.ensureAccessPoint(conn, envId, name);
        if (ap) volumeAccessPoints[name] = ap;
      }
    } else if (volumeNames.length > 0) {
      log(
        `[fargate] note: ${volumeNames.length} volume(s) are scratch space - ` +
          `this AWS stack has no EFS filesystem, so their contents are lost when the env stops. ` +
          `Redeploy infra/aws/withvibe-client-compute.cfn.yaml to add persistence.\n`
      );
    }

    // A repo bind mount resolves to a subdirectory of the workspace, which
    // only an access point can express — a task-scoped volume has no way to
    // name a path inside itself. Without a filesystem the mount is simply
    // unsatisfiable, and saying so now beats a container that starts on an
    // empty directory.
    if (probe.repoMounts.length > 0 && !conn.fileSystemId) {
      return {
        ok: false,
        failureMessage:
          `This compose file mounts ${probe.repoMounts
            .map((m) => `./${m.workspacePath}`)
            .join(", ")} from the repository clone, which needs the EFS ` +
          `filesystem this AWS stack does not have. Redeploy ` +
          `infra/aws/withvibe-client-compute.cfn.yaml to add it.`,
      };
    }
    for (const mount of probe.repoMounts) {
      const ap = await this.efs.ensureAccessPoint(
        conn,
        envId,
        mount.volumeName,
        `/${envId}/${WORKSPACE_VOLUME}/${mount.workspacePath}`
      );
      if (ap) volumeAccessPoints[mount.volumeName] = ap;
    }

    const translated = translateComposeToTaskDef({
      composeYaml,
      dotEnv,
      family: this.family(envId),
      logGroupName: conn.logGroupName!,
      region: conn.region!,
      executionRoleArn: conn.taskExecutionRoleArn!,
      taskRoleArn: conn.taskRoleArn!,
      fileSystemId: conn.fileSystemId,
      volumeAccessPoints,
      repoNames,
    });
    bindManagedFargateResources(translated.taskDefinition, grant);
    for (const note of translated.notes) log(`[fargate] note: ${note}\n`);

    // Repo volumes are declared here rather than by the translator: it is
    // pure, and only this layer can turn a workspace path into an access
    // point id.
    if (translated.repoMounts.length > 0) {
      translated.taskDefinition.volumes = [
        ...(translated.taskDefinition.volumes ?? []),
        ...translated.repoMounts.map((mount) => ({
          name: mount.volumeName,
          efsVolumeConfiguration: {
            fileSystemId: conn.fileSystemId!,
            transitEncryption: "ENABLED" as const,
            authorizationConfig: {
              accessPointId: volumeAccessPoints[mount.volumeName],
              iam: "ENABLED" as const,
            },
          },
        })),
      ];
    }

    // The clone that fills those mounts runs as a container in this task, so
    // the services that mount them can wait for it.
    const clonesInTask = await this.addRepoInitContainer(
      envId,
      translated.taskDefinition,
      translated.requiredRepos,
      translated.servicesNeedingRepos,
      log
    );

    // The sandbox AI: a runner container (claude CLI) rides in every
    // fargate task, serving the exec bridge the chat engine drives. The
    // bridge is fetched from the api at boot, so the task must be able to
    // reach the api on a public URL.
    const bridgeCert = await this.addRunnerContainer(
      envId,
      workspaceId,
      translated.taskDefinition,
      log,
      conn.fileSystemId,
      workspaceAccessPointId
    );
    // Include platform sidecars in the approved task's aggregate resource checks.
    bindManagedFargateResources(translated.taskDefinition, grant);

    return {
      ok: true,
      taskDefinition: translated.taskDefinition,
      servicePorts: translated.servicePorts,
      clonesInTask,
      bridgeCert,
    };
  }

  /**
   * Append the runner container (claude CLI + exec bridge) to the env's task
   * definition. Secrets policy: the Anthropic key and the bridge's TLS
   * private key travel ONLY via the task definition (TLS to the AWS API,
   * visible to the client account's admins — who own the sandbox anyway);
   * nothing secret ever crosses the bridge connection in cleartext because
   * the bridge itself is TLS with the generated cert.
   */
  /** Image every WithVibe-owned container in the task runs. */
  private runnerImage(): string {
    const namespace = process.env.WITHVIBE_IMAGE_NAMESPACE || "ghcr.io/withvibe";
    const tag = process.env.CLAUDE_RUNNER_FARGATE_TAG || process.env.WITHVIBE_VERSION || "latest";
    return `${namespace}/claude-runner:${tag}`;
  }

  /**
   * Add the container that materialises the env's repositories, and make the
   * services that mount them wait for it.
   *
   * The clone used to be driven from the platform once the task was up, which
   * put it strictly *after* every compose service had already started — fine
   * while nothing mounted the code, impossible once something does. As a
   * container it is part of the task's own startup, so ECS can order it.
   */
  private async addRepoInitContainer(
    envId: string,
    taskDef: RegisterTaskDefinitionCommandInput,
    requiredRepos: string[],
    servicesNeedingRepos: string[],
    log: (line: string) => void
  ): Promise<boolean> {
    const containers = taskDef.containerDefinitions ?? [];
    if (containers.some((c) => c.name === REPO_INIT_CONTAINER)) {
      throw new ComposeTranslateError(`"${REPO_INIT_CONTAINER}" is a reserved service name on Fargate envs`);
    }

    const planned = await this.sandboxRepos.plan(envId, requiredRepos);
    if (!planned.ok) {
      // With nothing mounting a repo this is survivable — the env comes up and
      // the reason is reported. With a mount it is not: fail now, while the
      // cause is still what gets shown.
      if (requiredRepos.length > 0) {
        throw new Error(
          `cannot set up the repositories this compose file mounts: ${
            planned.reason ?? "this env has no repositories attached"
          }`
        );
      }
      if (planned.reason) log(`[repos] skipped: ${planned.reason}\n`);
      return false;
    }

    containers.push({
      name: REPO_INIT_CONTAINER,
      image: this.runnerImage(),
      // Runs to completion. An essential container that exits takes the whole
      // task down with it, which is exactly what must not happen here.
      essential: false,
      command: ["sh", "-c", planned.script],
      environment: Object.entries(planned.env).map(([name, value]) => ({
        name,
        value,
      })),
      mountPoints: [{ sourceVolume: WORKSPACE_VOLUME, containerPath: "/workspace" }],
      logConfiguration: containers[0]?.logConfiguration,
    });

    for (const service of servicesNeedingRepos) {
      const container = containers.find((c) => c.name === service);
      if (!container) continue;
      container.dependsOn = [
        ...(container.dependsOn ?? []),
        // SUCCESS, not COMPLETE: a clone that failed leaves the directory this
        // service is about to mount empty, and the script exits non-zero
        // precisely so that this dependency stops the task here.
        { containerName: REPO_INIT_CONTAINER, condition: "SUCCESS" },
      ];
    }

    taskDef.containerDefinitions = containers;
    log(
      `[repos] clone runs in the task as "${REPO_INIT_CONTAINER}" ` +
        `(${planned.repoCount} repositor${planned.repoCount === 1 ? "y" : "ies"}, ` +
        `as ${planned.committer.name} <${planned.committer.email}>)\n`
    );
    if (servicesNeedingRepos.length > 0) {
      log(`[repos] ${servicesNeedingRepos.join(", ")} will not start until it succeeds\n`);
    }
    return true;
  }

  private async addRunnerContainer(
    envId: string,
    workspaceId: string,
    taskDef: RegisterTaskDefinitionCommandInput,
    log: (line: string) => void,
    fileSystemId: string | null,
    workspaceAccessPointId: string | null
  ): Promise<string> {
    const containers = taskDef.containerDefinitions ?? [];
    if (containers.some((c) => c.name === "withvibe-runner")) {
      throw new ComposeTranslateError(`"withvibe-runner" is a reserved service name on Fargate envs`);
    }
    const apiBase = fargateApiBaseUrl();
    if (!apiBase) {
      throw new Error(
        "Fargate envs need a publicly reachable api URL for the sandbox AI runner. " +
          "Set FARGATE_API_BASE_URL (or PUBLIC_API_BASE_URL / API_PUBLIC_URL) on the api."
      );
    }

    // Same key routing as the chat engines — user, then workspace, then the
    // deployment — except that the "user" here can only be the env's creator.
    // A turn cannot carry its own key the way it carries its own git
    // credential: the key is baked into the container at task start and
    // deliberately never travels over the bridge per-turn, so the identity
    // that exists at start time is the one available. Same reasoning as the
    // sandbox clone's committer.
    //
    // Reading only the workspace here used to contradict what the account page
    // promises ("your sessions use this key in preference to the workspace
    // key") — true for local envs, silently false for Fargate ones.
    const [ws, creator] = await Promise.all([
      this.prisma.client.workspace.findUnique({
        where: { id: workspaceId },
        select: { anthropicApiKey: true },
      }),
      this.prisma.client.env.findUnique({
        where: { id: envId },
        select: {
          createdById: true,
          createdBy: { select: { anthropicApiKey: true } },
        },
      }),
    ]);
    const key =
      creator?.createdBy?.anthropicApiKey ||
      ws?.anthropicApiKey ||
      process.env.ANTHROPIC_API_KEY ||
      process.env.CLAUDE_CODE_OAUTH_TOKEN ||
      "";
    const keyEnv: { name: string; value: string }[] = key
      ? [
          key.startsWith("sk-ant-oat")
            ? { name: "CLAUDE_CODE_OAUTH_TOKEN", value: key }
            : { name: "ANTHROPIC_API_KEY", value: key },
        ]
      : [];
    if (!key) {
      log(`[fargate] warning: no Anthropic API key configured — chat in this sandbox will fail until one is set\n`);
    }

    // Git in the sandbox authenticates against the proxy, never against
    // GitHub. Putting it in the container environment rather than in a repo's
    // config means the agent's own ad-hoc `git` commands are covered too, and
    // that nothing is left behind on the EFS volume when the task dies.
    // Attributed to the env's creator — the only identity that exists before
    // anyone has acted in the env. (Read above, alongside their Anthropic key:
    // both answers come off the same row.)
    const gitEnv = creator?.createdById ? this.gitProxy.gitConfigEnvFor(envId, creator.createdById) : {};
    if (!creator?.createdById) {
      log(
        `[fargate] note: this env has no recorded creator, so git inside the sandbox ` +
          `has no credential — repositories will not be cloned\n`
      );
    }

    const { cert, key: tlsKey } = await this.bridge.generateBridgeCert(envId);
    const image = this.runnerImage();

    containers.push({
      name: "withvibe-runner",
      image,
      essential: true,
      command: [
        "sh",
        "-c",
        // Fetch the bridge from the api (versions it with the api, no image
        // rebuilds) and run it. tini in the image reaps children.
        `curl -fsSL "$WV_BRIDGE_URL" -o /tmp/wv-bridge.js && exec node /tmp/wv-bridge.js`,
      ],
      environment: [
        { name: "WV_BRIDGE_URL", value: `${apiBase.replace(/\/$/, "")}/api/fargate/bridge.js` },
        { name: "WV_BRIDGE_PORT", value: String(FARGATE_BRIDGE_PORT) },
        { name: "WV_BRIDGE_TOKEN", value: this.bridge.bridgeToken(envId) },
        {
          name: "WV_BRIDGE_TLS_CERT_B64",
          value: Buffer.from(cert, "utf-8").toString("base64"),
        },
        {
          name: "WV_BRIDGE_TLS_KEY_B64",
          value: Buffer.from(tlsKey, "utf-8").toString("base64"),
        },
        // The container runs as root; IS_SANDBOX is Claude Code's documented
        // escape hatch so bypassPermissions works in containerized hosts.
        { name: "IS_SANDBOX", value: "1" },
        { name: "HOME", value: "/workspace/.withvibe/home" },
        { name: "GIT_TERMINAL_PROMPT", value: "0" },
        ...Object.entries(gitEnv).map(([name, value]) => ({ name, value })),
        ...keyEnv,
      ],
      portMappings: [{ containerPort: FARGATE_BRIDGE_PORT, protocol: "tcp" }],
      mountPoints: [{ sourceVolume: WORKSPACE_VOLUME, containerPath: "/workspace" }],
      // COMPLETE, not SUCCESS: the agent should open on a finished workspace,
      // but a repository that would not clone is a thing to come in and
      // diagnose — so the runner comes up either way.
      ...(containers.some((c) => c.name === REPO_INIT_CONTAINER)
        ? {
            dependsOn: [{ containerName: REPO_INIT_CONTAINER, condition: "COMPLETE" as const }],
          }
        : {}),
      healthCheck: {
        command: ["CMD-SHELL", `curl -skf https://127.0.0.1:${FARGATE_BRIDGE_PORT}/healthz || exit 1`],
        interval: 15,
        timeout: 5,
        retries: 3,
        startPeriod: 60,
      },
      logConfiguration: containers[0]?.logConfiguration,
    });
    taskDef.containerDefinitions = containers;
    taskDef.volumes = [
      ...(taskDef.volumes ?? []),
      workspaceAccessPointId && fileSystemId
        ? {
            name: WORKSPACE_VOLUME,
            efsVolumeConfiguration: {
              fileSystemId,
              transitEncryption: "ENABLED" as const,
              authorizationConfig: {
                accessPointId: workspaceAccessPointId,
                iam: "ENABLED" as const,
              },
            },
          }
        : { name: WORKSPACE_VOLUME },
    ];
    log(`[fargate] runner container added (${image})\n`);
    return cert;
  }

  private family(envId: string): string {
    // Task definition family: letters, numbers, hyphens, underscores; ≤255.
    return `withvibe-${envId}`.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 255);
  }

  private async readDotEnv(envDir: string): Promise<Record<string, string>> {
    try {
      const raw = await readFile(path.join(envDir, ".env"), "utf-8");
      const out: Record<string, string> = {};
      for (const line of raw.split("\n")) {
        const t = line.trim();
        if (!t || t.startsWith("#")) continue;
        const idx = t.indexOf("=");
        if (idx === -1) continue;
        const key = t.slice(0, idx).trim();
        let val = t.slice(idx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        out[key] = val;
      }
      return out;
    } catch {
      return {};
    }
  }
}
