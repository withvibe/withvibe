import { Module, forwardRef } from "@nestjs/common";
import { McpTokenModule } from "../mcp-bridge/mcp-token.module";
import { RunnerModule } from "../runner/runner.module";
import { EnvCloneModule } from "../env-clones/env-clone.module";
import { GitProxyModule } from "../git-proxy/git-proxy.module";
import { SlackModule } from "../slack/slack.module";
import { ChatContextService } from "./chat-context.service";
import { McpAssemblyService } from "./context/mcp-assembly.service";
import { ContextBlocksService } from "./context/context-blocks.service";
import { ChatStreamService } from "./chat-stream.service";
import { ClaudeCodeEngineService } from "./claude-code-engine.service";
import { ModelRouterService } from "./model-router.service";
import { TitleGeneratorService } from "./title-generator.service";
import { EnvKnowledgeService } from "./env-knowledge.service";
import { WorkspaceKnowledgeService } from "./workspace-knowledge.service";
import { MemberMemoryService } from "./member-memory.service";
import { HumanQuestionService } from "./human-question.service";
import { PendingQuestionsService } from "./pending-questions.service";
import { QuestionsController } from "./questions.controller";
import { MemoryMirrorService } from "./memory-mirror.service";
import { ExternalContextMcpService } from "./external-context-mcp.service";
import { SessionsService } from "./sessions.service";
import { MessagesService } from "./messages.service";
import { ActiveRunsService } from "./active-runs.service";
import { SecurityScanService } from "./security-scan.service";
import { DelegatedTaskService } from "./delegated-task.service";
import { WorkflowService } from "./workflow.service";
import { WorkflowCrudService } from "./workflow-crud.service";
import { WorkflowController, WorkflowRunsController } from "./workflow.controller";
import { SessionsController } from "./sessions.controller";
import { SlashCommandsService } from "./slash-commands.service";
import { SlashCommandsController } from "./slash-commands.controller";
import { MessagesController } from "./messages.controller";
import { SecurityScanController } from "./security-scan.controller";
import { InboxController } from "./inbox.controller";
import { ActiveRunsController } from "./active-runs.controller";
import { AttachmentsController } from "./attachments.controller";
import { BenchService } from "./bench/bench.service";
import { BenchController } from "./bench/bench.controller";

@Module({
  imports: [
    McpTokenModule,
    RunnerModule,
    EnvCloneModule,
    // Supplies the per-(env, user) git credential the engine stamps onto each
    // turn, so the agent's git runs as whoever is speaking.
    GitProxyModule,
    forwardRef(() => SlackModule),
  ],
  controllers: [
    WorkflowController,
    WorkflowRunsController,
    SessionsController,
    SlashCommandsController,
    MessagesController,
    SecurityScanController,
    InboxController,
    ActiveRunsController,
    AttachmentsController,
    BenchController,
    QuestionsController,
  ],
  providers: [
    ChatContextService,
    McpAssemblyService,
    ContextBlocksService,
    ChatStreamService,
    ClaudeCodeEngineService,
    ModelRouterService,
    TitleGeneratorService,
    EnvKnowledgeService,
    WorkspaceKnowledgeService,
    MemberMemoryService,
    HumanQuestionService,
    MemoryMirrorService,
    ExternalContextMcpService,
    SessionsService,
    SlashCommandsService,
    MessagesService,
    ActiveRunsService,
    SecurityScanService,
    DelegatedTaskService,
    WorkflowService,
    WorkflowCrudService,
    BenchService,
    PendingQuestionsService,
  ],
  exports: [
    EnvKnowledgeService,
    WorkspaceKnowledgeService,
    MemberMemoryService,
    HumanQuestionService,
    // Exposed so EnvsService can abort in-flight agent runs on env delete —
    // otherwise a mid-build orchestrator keeps writing into a clone path
    // that's about to be removed, leaving orphan files/containers.
    ActiveRunsService,
    // SlackEventHandlerService → MessagesService.startSessionTurn (via
    // SlackModule's forwardRef back into ChatModule).
    MessagesService,
  ],
})
export class ChatModule {}
