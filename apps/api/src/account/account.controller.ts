import { Body, Controller, Get, Patch, UseGuards } from "@nestjs/common";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import type { AuthUser } from "../auth/jwt.strategy";
import { AccountService } from "./account.service";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { updateAccountSchema, type UpdateAccountDto } from "./dto/account.dto";

@Controller("account")
@UseGuards(JwtAuthGuard)
export class AccountController {
  constructor(private readonly account: AccountService) {}

  @Get()
  me(@CurrentUser() user: AuthUser) {
    return this.account.me(user.id);
  }

  @Patch()
  update(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(updateAccountSchema)) dto: UpdateAccountDto) {
    return this.account.update(user.id, dto);
  }
}
