import { Global, Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { GitProxyModule } from "../git-proxy/git-proxy.module";
import { EnvLogBufferService } from "./env-log-buffer.service";
import { LocalDockerDriver } from "./local-docker.driver";
import { EnvComputeService } from "./env-compute.service";
import { AwsClientsService } from "./fargate/aws-clients.service";
import { AwsConnectionService } from "./fargate/aws-connection.service";
import { AwsConnectionController } from "./fargate/aws-connection.controller";
import { FargatePublicController } from "./fargate/fargate-public.controller";
import { TraefikDynamicService } from "./fargate/traefik-dynamic.service";
import { FargateExecService } from "./fargate/fargate-exec.service";
import { EfsStorageService } from "./fargate/efs-storage.service";
import { SandboxReposService } from "./fargate/sandbox-repos.service";
import { FargateDriver } from "./fargate/fargate.driver";
import { FargateReaperService } from "./fargate/fargate-reaper.service";
import { ComputeRuntimeService } from "./runtime/compute-runtime.service";
import { ComputeRuntimeController } from "./runtime/compute-runtime.controller";
import { ReliableLifecycleService } from "./runtime/reliable-lifecycle.service";
import { LifecycleRelayController } from "./runtime/lifecycle-relay.controller";
import { FargateConnectionResolverService } from "./fargate/fargate-connection-resolver.service";
import { ManagedComputeController } from "./managed-compute.controller";
import { managedComputeProviders } from "../common/managed-compute-composition";
import { MANAGED_FARGATE_ADMISSION } from "./fargate/managed-fargate-admission";

/**
 * The compute-target seam: per-env driver resolution (local docker, Fargate)
 * plus the target-agnostic lifecycle log buffer, plus the per-workspace
 * client-AWS-account connection the Fargate driver runs against. Global for
 * the same reason DockerModule is — the env lifecycle is reached from
 * controllers, MCP servers, chat, and terminal alike.
 */
@Global()
@Module({
  imports: [AuthModule, GitProxyModule],
  controllers: [
    AwsConnectionController,
    FargatePublicController,
    ComputeRuntimeController,
    LifecycleRelayController,
    ManagedComputeController,
  ],
  providers: [
    EnvLogBufferService,
    ComputeRuntimeService,
    ReliableLifecycleService,
    LocalDockerDriver,
    AwsClientsService,
    AwsConnectionService,
    FargateConnectionResolverService,
    TraefikDynamicService,
    FargateExecService,
    EfsStorageService,
    SandboxReposService,
    FargateDriver,
    EnvComputeService,
    FargateReaperService,
    ...managedComputeProviders(),
  ],
  exports: [
    EnvLogBufferService,
    EnvComputeService,
    AwsConnectionService,
    FargateConnectionResolverService,
    ...(process.env.CLOUD_MANAGED_COMPUTE_ENABLED === "true" ? [MANAGED_FARGATE_ADMISSION] : []),
    FargateExecService,
  ],
})
export class ComputeModule {}
