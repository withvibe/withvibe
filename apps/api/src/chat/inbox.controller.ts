import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Post, UseGuards } from "@nestjs/common";
import { QuestionClosedError, QuestionEmptyAnswerError, QuestionNotFoundError } from "./human-question.service";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { answerInboxSchema, type AnswerInboxDto } from "./dto/chat.dto";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import type { AuthUser } from "../auth/jwt.strategy";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { HumanQuestionService } from "./human-question.service";

@Controller("workspaces/:workspaceId/inbox")
@UseGuards(JwtAuthGuard)
export class InboxController {
  constructor(
    private readonly access: WorkspaceAccessService,
    private readonly questions: HumanQuestionService
  ) {}

  @Get()
  async list(@CurrentUser() user: AuthUser, @Param("workspaceId") workspaceId: string) {
    await this.access.member(user.id, workspaceId);
    return this.questions.listForUser(user.id, workspaceId);
  }

  @Get("count")
  async count(@CurrentUser() user: AuthUser, @Param("workspaceId") workspaceId: string) {
    await this.access.member(user.id, workspaceId);
    const pending = await this.questions.pendingCount(user.id, workspaceId);
    return { pending };
  }

  @Post(":questionId/answer")
  async answer(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("questionId") questionId: string,
    @Body(new ZodValidationPipe(answerInboxSchema)) dto: AnswerInboxDto
  ) {
    await this.access.member(user.id, workspaceId);
    try {
      return await this.questions.answer(user.id, questionId, dto.answer);
    } catch (err) {
      throw mapQuestionError(err);
    }
  }

  @Post(":questionId/dismiss")
  async dismiss(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("questionId") questionId: string
  ) {
    await this.access.member(user.id, workspaceId);
    try {
      return await this.questions.dismiss(user.id, questionId);
    } catch (err) {
      throw mapQuestionError(err);
    }
  }
}

/** Domain errors carry their own meaning — no message sniffing at the edge. */
function mapQuestionError(err: unknown): Error {
  if (err instanceof QuestionNotFoundError) return new NotFoundException(err.message);
  if (err instanceof QuestionClosedError || err instanceof QuestionEmptyAnswerError) {
    return new BadRequestException(err.message);
  }
  return err instanceof Error ? err : new Error(String(err));
}
