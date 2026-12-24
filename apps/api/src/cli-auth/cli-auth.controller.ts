import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { CurrentUser } from "../auth/current-user.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import {
  confirmCliAuthSchema,
  initiateCliAuthSchema,
  type ConfirmCliAuthDto,
  type InitiateCliAuthDto,
} from "./dto/cli-auth.dto";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import type { AuthUser } from "../auth/jwt.strategy";
import { CliAuthService } from "./cli-auth.service";

@Controller("cli-auth")
export class CliAuthController {
  constructor(private readonly cliAuth: CliAuthService) {}

  @Post("initiate")
  @HttpCode(HttpStatus.OK)
  async initiate(@Body(new ZodValidationPipe(initiateCliAuthSchema)) dto: InitiateCliAuthDto) {
    return this.cliAuth.initiate(dto.label ?? null);
  }

  @Get("code/:code")
  describe(@Param("code") code: string) {
    if (!code) throw new BadRequestException("code required");
    return this.cliAuth.describe(code.trim());
  }

  @Get("poll")
  poll(@Query("code") code: string | undefined) {
    if (!code) throw new BadRequestException("code required");
    return this.cliAuth.poll(code.trim());
  }

  @Post("confirm")
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async confirm(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(confirmCliAuthSchema)) dto: ConfirmCliAuthDto
  ) {
    await this.cliAuth.confirm(dto.code, user.id);
    return { ok: true };
  }
}
