import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  UseGuards,
} from "@nestjs/common";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import type { AuthUser } from "../auth/jwt.strategy";
import { DemoModeService } from "../common/demo-mode.service";
import { WorkspacesService } from "./workspaces.service";
import { SecretsService } from "./secrets.service";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import {
  secretNameSchema,
  updateSecretSchema,
  upsertSecretSchema,
  type UpdateSecretDto,
  type UpsertSecretDto,
} from "./dto/secret.dto";
import { updateStorageSchema, type UpdateStorageDto } from "./dto/storage.dto";
import {
  createWorkspaceSchema,
  updateIntegrationsSchema,
  type CreateWorkspaceDto,
  type UpdateIntegrationsDto,
} from "./dto/workspace.dto";

@Controller("workspaces")
@UseGuards(JwtAuthGuard)
export class WorkspacesController {
  constructor(
    private readonly workspaces: WorkspacesService,
    private readonly secrets: SecretsService,
    private readonly demo: DemoModeService
  ) {}

  /** Settings are read-only for public demo visitors. */
  private assertNotDemo() {
    if (this.demo.enabled) {
      throw new ForbiddenException("Settings are read-only in demo mode");
    }
  }

  @Post()
  @HttpCode(201)
  create(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(createWorkspaceSchema)) dto: CreateWorkspaceDto) {
    return this.workspaces.create(user.id, dto);
  }

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.workspaces.listForUser(user.id);
  }

  @Get(":id")
  detail(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.workspaces.detail(user.id, id);
  }

  @Get(":id/bootstrap")
  bootstrap(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.workspaces.bootstrap(user.id, id);
  }

  @Get(":id/settings/integrations")
  getIntegrations(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.workspaces.getIntegrations(user.id, id);
  }

  @Patch(":id/settings/integrations")
  updateIntegrations(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(updateIntegrationsSchema)) dto: UpdateIntegrationsDto
  ) {
    this.assertNotDemo();
    return this.workspaces.updateIntegrations(user.id, id, dto);
  }

  @Get(":id/settings/storage")
  getStorage(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.workspaces.getStorage(user.id, id);
  }

  @Patch(":id/settings/storage")
  updateStorage(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(updateStorageSchema)) dto: UpdateStorageDto
  ) {
    this.assertNotDemo();
    return this.workspaces.updateStorage(user.id, id, dto);
  }

  @Post(":id/settings/storage/test")
  @HttpCode(200)
  testStorage(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.workspaces.testStorage(user.id, id);
  }

  @Post(":id/settings/storage/migrate")
  @HttpCode(200)
  migrateStorage(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    this.assertNotDemo();
    return this.workspaces.migrateEnvsToConfiguredStorage(user.id, id);
  }

  @Get(":id/settings/secrets")
  listSecrets(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.secrets.list(user.id, id);
  }

  @Post(":id/settings/secrets")
  @HttpCode(201)
  createSecret(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(upsertSecretSchema)) dto: UpsertSecretDto
  ) {
    this.assertNotDemo();
    return this.secrets.upsert(user.id, id, dto);
  }

  @Put(":id/settings/secrets/:name")
  updateSecret(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Param("name", new ZodValidationPipe(secretNameSchema)) name: string,
    @Body(new ZodValidationPipe(updateSecretSchema)) dto: UpdateSecretDto
  ) {
    this.assertNotDemo();
    return this.secrets.update(user.id, id, name, dto);
  }

  @Delete(":id/settings/secrets/:name")
  deleteSecret(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Param("name", new ZodValidationPipe(secretNameSchema)) name: string
  ) {
    this.assertNotDemo();
    return this.secrets.delete(user.id, id, name);
  }
}
