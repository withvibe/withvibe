import { Body, Controller, ForbiddenException, Get, Param, Post, UseGuards } from "@nestjs/common";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import type { AuthUser } from "../auth/jwt.strategy";
import { DemoModeService } from "../common/demo-mode.service";
import { GitService } from "./git.service";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import {
  commitAllSchema,
  commitSchema,
  createPullRequestSchema,
  pullSchema,
  recoverSchema,
  type CommitAllDto,
  type CommitDto,
  type CreatePullRequestDto,
  type PullDto,
  type RecoverDto,
} from "./dto/git.dto";

@Controller("workspaces/:workspaceId/envs/:envId/git")
@UseGuards(JwtAuthGuard)
export class GitController {
  constructor(
    private readonly git: GitService,
    private readonly demo: DemoModeService
  ) {}

  /**
   * Git writes (commit / push / merge / PR) mutate the visitor's cloned repo
   * and can reach GitHub — both are off-limits in the public demo. Reads
   * (status/diff/history) and pull/recover stay open so the sandbox is still
   * explorable. Enforced server-side because the demo is public and the client
   * buttons alone can be bypassed.
   */
  private assertNotDemo(): void {
    if (this.demo.enabled) {
      throw new ForbiddenException("Committing and pushing are disabled in the demo");
    }
  }

  @Get("summary")
  summary(@CurrentUser() user: AuthUser, @Param("workspaceId") workspaceId: string, @Param("envId") envId: string) {
    return this.git.envSummary(user.id, workspaceId, envId);
  }

  @Get("repos/:envRepoId/status")
  status(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("envRepoId") envRepoId: string
  ) {
    return this.git.repoStatus(user.id, workspaceId, envId, envRepoId);
  }

  @Get("repos/:envRepoId/diff")
  diff(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("envRepoId") envRepoId: string
  ) {
    return this.git.repoDiff(user.id, workspaceId, envId, envRepoId);
  }

  @Get("repos/:envRepoId/history")
  history(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("envRepoId") envRepoId: string
  ) {
    return this.git.repoHistory(user.id, workspaceId, envId, envRepoId);
  }

  @Post("repos/:envRepoId/commit")
  commit(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("envRepoId") envRepoId: string,
    @Body(new ZodValidationPipe(commitSchema)) dto: CommitDto
  ) {
    this.assertNotDemo();
    return this.git.commit(user.id, workspaceId, envId, envRepoId, dto.message, dto.paths);
  }

  @Post("repos/:envRepoId/push")
  push(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("envRepoId") envRepoId: string
  ) {
    this.assertNotDemo();
    return this.git.push(user.id, workspaceId, envId, envRepoId);
  }

  @Post("repos/:envRepoId/merge")
  merge(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("envRepoId") envRepoId: string
  ) {
    this.assertNotDemo();
    return this.git.mergeToBase(user.id, workspaceId, envId, envRepoId);
  }

  @Post("repos/:envRepoId/pr")
  pr(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("envRepoId") envRepoId: string,
    @Body(new ZodValidationPipe(createPullRequestSchema)) dto: CreatePullRequestDto
  ) {
    this.assertNotDemo();
    return this.git.createPullRequest(user.id, workspaceId, envId, envRepoId, dto);
  }

  @Post("repos/:envRepoId/suggest-message")
  suggest(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("envRepoId") envRepoId: string
  ) {
    return this.git.suggestCommitMessage(user.id, workspaceId, envId, envRepoId);
  }

  @Post("all/commit")
  commitAll(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Body(new ZodValidationPipe(commitAllSchema)) dto: CommitAllDto
  ) {
    this.assertNotDemo();
    return this.git.commitAll(user.id, workspaceId, envId, dto.message);
  }

  @Post("all/push")
  pushAll(@CurrentUser() user: AuthUser, @Param("workspaceId") workspaceId: string, @Param("envId") envId: string) {
    this.assertNotDemo();
    return this.git.pushAll(user.id, workspaceId, envId);
  }

  @Post("repos/:envRepoId/pull")
  pull(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("envRepoId") envRepoId: string,
    @Body(new ZodValidationPipe(pullSchema)) dto: PullDto
  ) {
    return this.git.pull(user.id, workspaceId, envId, envRepoId, dto);
  }

  @Post("all/pull")
  pullAll(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Body(new ZodValidationPipe(pullSchema)) dto: PullDto
  ) {
    return this.git.pullAll(user.id, workspaceId, envId, dto);
  }

  @Post("repos/:envRepoId/recover")
  recover(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("envRepoId") envRepoId: string,
    @Body(new ZodValidationPipe(recoverSchema)) dto: RecoverDto
  ) {
    return this.git.recoverFromBackup(user.id, workspaceId, envId, envRepoId, dto.backupRef);
  }
}
