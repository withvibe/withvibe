import { Module } from "@nestjs/common";
import { WorkspacesController } from "./workspaces.controller";
import { WorkspacesService } from "./workspaces.service";
import { SecretsService } from "./secrets.service";
import { DemoSeedService } from "./demo/demo-seed.service";
import { ReposModule } from "../repos/repos.module";
import { SlackModule } from "../slack/slack.module";

@Module({
  imports: [ReposModule, SlackModule],
  controllers: [WorkspacesController],
  providers: [WorkspacesService, SecretsService, DemoSeedService],
  exports: [WorkspacesService, SecretsService],
})
export class WorkspacesModule {}
