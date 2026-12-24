import { Injectable } from "@nestjs/common";
import type { CreatePullRequestDto, PullDto } from "./dto/git.dto";
import { GitStatusService } from "./git-status.service";
import { GitSyncService } from "./git-sync.service";

/**
 * Facade over the focused git services. GitController (and any future
 * consumer) talks to this one class with the same public signatures the
 * original monolith had; the read-only views live in GitStatusService, the
 * mutating flows in GitSyncService, GitHub REST in GithubApiClient, and the
 * shared target/env plumbing in GitTargetsService.
 */
@Injectable()
export class GitService {
  constructor(
    private readonly status: GitStatusService,
    private readonly sync: GitSyncService
  ) {}

  // ---- status / diff / history ----------------------------------------

  repoStatus(userId: string, workspaceId: string, envId: string, envRepoId: string) {
    return this.status.repoStatus(userId, workspaceId, envId, envRepoId);
  }

  envSummary(userId: string, workspaceId: string, envId: string) {
    return this.status.envSummary(userId, workspaceId, envId);
  }

  repoDiff(userId: string, workspaceId: string, envId: string, envRepoId: string) {
    return this.status.repoDiff(userId, workspaceId, envId, envRepoId);
  }

  repoHistory(userId: string, workspaceId: string, envId: string, envRepoId: string) {
    return this.status.repoHistory(userId, workspaceId, envId, envRepoId);
  }

  // ---- commit / push / pull -------------------------------------------

  commit(userId: string, workspaceId: string, envId: string, envRepoId: string, message: string, paths?: string[]) {
    return this.sync.commit(userId, workspaceId, envId, envRepoId, message, paths);
  }

  commitAll(userId: string, workspaceId: string, envId: string, message: string) {
    return this.sync.commitAll(userId, workspaceId, envId, message);
  }

  push(userId: string, workspaceId: string, envId: string, envRepoId: string) {
    return this.sync.push(userId, workspaceId, envId, envRepoId);
  }

  pushAll(userId: string, workspaceId: string, envId: string) {
    return this.sync.pushAll(userId, workspaceId, envId);
  }

  pull(userId: string, workspaceId: string, envId: string, envRepoId: string, options: PullDto = {}) {
    return this.sync.pull(userId, workspaceId, envId, envRepoId, options);
  }

  pullAll(userId: string, workspaceId: string, envId: string, options: PullDto = {}) {
    return this.sync.pullAll(userId, workspaceId, envId, options);
  }

  recoverFromBackup(userId: string, workspaceId: string, envId: string, envRepoId: string, backupRef: string) {
    return this.sync.recoverFromBackup(userId, workspaceId, envId, envRepoId, backupRef);
  }

  // ---- GitHub (PR / merge) and AI -------------------------------------

  createPullRequest(userId: string, workspaceId: string, envId: string, envRepoId: string, body: CreatePullRequestDto) {
    return this.sync.createPullRequest(userId, workspaceId, envId, envRepoId, body);
  }

  mergeToBase(userId: string, workspaceId: string, envId: string, envRepoId: string) {
    return this.sync.mergeToBase(userId, workspaceId, envId, envRepoId);
  }

  suggestCommitMessage(userId: string, workspaceId: string, envId: string, envRepoId: string) {
    return this.sync.suggestCommitMessage(userId, workspaceId, envId, envRepoId);
  }
}
