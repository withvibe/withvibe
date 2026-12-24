import { Body, Controller, Get, HttpCode, HttpStatus, Post, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { CurrentUser } from "./current-user.decorator";
import type { AuthUser } from "./jwt.strategy";
import { JwtAuthGuard } from "./jwt-auth.guard";
import { AuthService } from "./auth.service";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { LoginDto, RegisterDto, type LoginInput, type RegisterInput } from "./dto/auth.dto";
import { DemoProvisionService } from "../demo/demo-provision.service";

@Controller("auth")
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly demoProvision: DemoProvisionService
  ) {}

  @Post("register")
  @HttpCode(HttpStatus.CREATED)
  async register(
    @Body(new ZodValidationPipe(RegisterDto)) input: RegisterInput,
    @Res({ passthrough: true }) res: Response
  ) {
    const user = await this.auth.register(input);
    // Demo mode: spin up the visitor's isolated workspace + aquarium env now
    // (no-op otherwise). Awaited so the post-register redirect lands them in
    // the new workspace; the env clone/build continues asynchronously. The
    // call is best-effort and never throws.
    await this.demoProvision.provisionDemoWorkspace(user.id);
    const token = this.auth.signSessionToken(user);
    this.auth.setSessionCookie(res, token);
    return { id: user.id, email: user.email };
  }

  @Post("login")
  @HttpCode(HttpStatus.OK)
  async login(@Body(new ZodValidationPipe(LoginDto)) input: LoginInput, @Res({ passthrough: true }) res: Response) {
    const user = await this.auth.login(input);
    const token = this.auth.signSessionToken(user);
    this.auth.setSessionCookie(res, token);
    return { id: user.id, email: user.email };
  }

  @Post("logout")
  @HttpCode(HttpStatus.NO_CONTENT)
  logout(@Res({ passthrough: true }) res: Response) {
    this.auth.clearSessionCookie(res);
  }

  @Get("me")
  @UseGuards(JwtAuthGuard)
  me(@CurrentUser() user: AuthUser) {
    return this.auth.sessionProfile(user.id);
  }
}
