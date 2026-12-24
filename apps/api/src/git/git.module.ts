import { Module } from "@nestjs/common";
import { GitProxyModule } from "../git-proxy/git-proxy.module";
import { GitController } from "./git.controller";
import { GitService } from "./git.service";
import { GitStatusService } from "./git-status.service";
import { GitSyncService } from "./git-sync.service";
import { GitTargetsService } from "./git-targets.service";
import { GithubApiClient } from "./github-api.client";

/** GitProxyModule supplies the per-(env, user) credential a sandbox repo's
 * git commands run with; the exec bridge itself comes from the global
 * ComputeModule. */
@Module({
  imports: [GitProxyModule],
  controllers: [GitController],
  providers: [GitService, GitStatusService, GitSyncService, GitTargetsService, GithubApiClient],
})
export class GitModule {}
