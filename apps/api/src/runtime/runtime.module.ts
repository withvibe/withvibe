import { Global, Module } from "@nestjs/common";
import { RUNTIME_ADAPTER } from "./runtime-adapter.token";
import { DockerRuntimeAdapter } from "./docker-runtime.adapter";
import { KubernetesRuntimeAdapter } from "./kubernetes-runtime.adapter";
import { TtlReaperService } from "./k8s/ttl-reaper.service";

const DRIVER = (process.env.RUNTIME_DRIVER || "docker").toLowerCase();

@Global()
@Module({
  providers: [
    DockerRuntimeAdapter,
    KubernetesRuntimeAdapter,
    {
      provide: RUNTIME_ADAPTER,
      useFactory: (
        docker: DockerRuntimeAdapter,
        k8s: KubernetesRuntimeAdapter,
      ) => {
        if (DRIVER === "kubernetes" || DRIVER === "k8s") return k8s;
        return docker;
      },
      inject: [DockerRuntimeAdapter, KubernetesRuntimeAdapter],
    },
    ...(DRIVER === "kubernetes" || DRIVER === "k8s" ? [TtlReaperService] : []),
  ],
  exports: [RUNTIME_ADAPTER],
})
export class RuntimeModule {}
