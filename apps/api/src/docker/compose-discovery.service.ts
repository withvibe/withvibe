import { Injectable } from "@nestjs/common";
import { access, readdir } from "fs/promises";
import path from "path";
import { ensureEnvDir } from "../common/repo-base-dir";
import { PrismaService } from "../prisma/prisma.service";
import { EnvCloneService } from "../env-clones/env-clone.service";
import { StorageService } from "../storage/storage.service";

// ---------- constants ------------------------------------------------------

const COMPOSE_FILENAMES = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"];

// ---------- types ----------------------------------------------------------

export type ComposeContext = {
  composeFile: string;
  source: "custom" | "workspace" | "repo";
  repoName?: string;
  // The env's own directory — the containment root the compose-security
  // gate uses: bind-mount sources must resolve inside it.
  envDir: string;
};

/**
 * Resolves WHICH compose file an env runs: env-level custom compose, an
 * uploaded asset, the env root, or the first attached repo clone that carries
 * one — materializing durable storage and env clones along the way so the
 * winning file actually exists on disk. Target-agnostic by design (see
 * getEnvironmentCompose), consumed through the DockerService facade.
 */
@Injectable()
export class ComposeDiscoveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly envClones: EnvCloneService,
    private readonly storage: StorageService
  ) {}

  private async fileExists(p: string): Promise<boolean> {
    try {
      await access(p);
      return true;
    } catch {
      return false;
    }
  }

  private async detectCompose(repoPath: string): Promise<string | null> {
    for (const f of COMPOSE_FILENAMES) {
      const p = path.join(repoPath, f);
      if (await this.fileExists(p)) return p;
    }
    return null;
  }

  /** Same as detectCompose but walks subfolders (depth-bounded). For uploads
   *  like `./assets/someConf/docker-compose.yml`. */
  private async detectComposeRecursive(dir: string, depth = 3): Promise<string | null> {
    const hit = await this.detectCompose(dir);
    if (hit) return hit;
    if (depth <= 0) return null;
    let names: string[] = [];
    try {
      names = await readdir(dir);
    } catch {
      return null;
    }
    for (const name of names) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const sub = path.join(dir, name);
      let isDir = false;
      try {
        const st = await access(sub).then(
          () => true,
          () => false
        );
        if (!st) continue;
        const { lstat } = await import("fs/promises");
        const s = await lstat(sub);
        isDir = s.isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      const hit = await this.detectComposeRecursive(sub, depth - 1);
      if (hit) return hit;
    }
    return null;
  }

  /** Public because compose-source resolution is target-agnostic: the
   * FargateDriver resolves the same compose file (materialized on the
   * platform host) and translates it to a task definition instead of
   * running it on the local daemon. */
  async getEnvironmentCompose(envId: string): Promise<ComposeContext | { error: string }> {
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      include: {
        envRepos: { include: { repo: { include: { clone: true } } } },
      },
    });
    if (!env) return { error: "Environment not found" };

    const envDir = this.envClones.envDir(env.workspaceId, envId);
    await ensureEnvDir(envDir);

    // Materialize durable storage (compose + assets) into envDir so Docker
    // can bind-mount. No-op when storage IS the env clone dir.
    await this.storage.syncToEnvClone(env.workspaceId, envId);

    // Ensure an env clone exists for every attached repo whose clone is ready.
    const envClonePaths = new Map<string, string>();
    for (const er of env.envRepos) {
      if (er.repo.clone?.cloneStatus !== "ready") continue;
      const res = await this.envClones.ensureEnvClone(er.id);
      if ("error" in res) {
        return {
          error: `Env clone for ${er.repo.name} failed: ${res.error}`,
        };
      }
      // Sandbox envs have no host clone to bind-mount — the task clones its
      // own repositories. Nothing to add to the compose file.
      if ("skipped" in res) continue;
      envClonePaths.set(er.id, res.localPath);
    }

    // 1) Env-level custom compose overrides everything.
    if (env.composeFile && env.composeFile.trim()) {
      const customPath = this.storage.composeEnvClonePath(envId, envDir);
      // syncToEnvClone already wrote it; in the rare case the DB has compose
      // but storage doesn't (older envs), fall back to a one-shot write.
      try {
        await access(customPath);
      } catch {
        await this.storage.writeCompose(env.workspaceId, envId, env.composeFile);
        await this.storage.syncToEnvClone(env.workspaceId, envId);
      }
      return { composeFile: customPath, source: "custom", envDir };
    }

    // 2) Uploaded assets folder — if the user dropped a compose under
    //    ./assets/ (or any subfolder of it), treat it like a user-provided
    //    compose.
    const assetsDir = path.join(envDir, "assets");
    const assetCompose = await this.detectComposeRecursive(assetsDir);
    if (assetCompose) {
      return { composeFile: assetCompose, source: "workspace", envDir };
    }

    // 3) Env-root compose — natural spot for multi-repo setups.
    const envRootCompose = await this.detectCompose(envDir);
    if (envRootCompose) {
      return { composeFile: envRootCompose, source: "workspace", envDir };
    }

    // 3) Repo-level compose — first env clone with a compose file wins.
    if (env.envRepos.length === 0) {
      return {
        error:
          "No compose file found at the env root and no repositories attached. Attach a repo, paste a compose file in env settings, or ask the AI to generate one.",
      };
    }

    const readyRepos = env.envRepos.filter((er) => envClonePaths.has(er.id));
    if (readyRepos.length === 0) {
      return { error: "Repositories are still cloning. Try again shortly." };
    }

    for (const er of readyRepos) {
      const clonePath = envClonePaths.get(er.id)!;
      const compose = await this.detectCompose(clonePath);
      if (compose) {
        return {
          composeFile: compose,
          source: "repo",
          repoName: er.repo.name,
          envDir,
        };
      }
    }

    const repoList = readyRepos.map((r) => r.repo.name).join(", ");
    return {
      error:
        `No docker-compose.yml found at the env root or in attached repos (${repoList}).\n\n` +
        "Ask the AI in chat to analyze your repo and generate one — or paste a compose file via the Compose section on this page.",
    };
  }
}
