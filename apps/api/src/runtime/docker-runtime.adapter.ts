import { Injectable } from "@nestjs/common";
import type { ChildProcess } from "child_process";
import { DockerService } from "../docker/docker.service";
import type {
  RuntimeAdapter,
  ListContainersResult,
  ServiceLogsOk,
  ServiceLogsFail,
  LogSubscriber,
} from "./runtime-adapter.interface";

@Injectable()
export class DockerRuntimeAdapter implements RuntimeAdapter {
  constructor(private readonly docker: DockerService) {}

  startEnvironment(envId: string): Promise<void> {
    return this.docker.startEnvironment(envId);
  }

  stopEnvironment(
    envId: string,
    options?: { purgeVolumes?: boolean },
  ): Promise<void> {
    return this.docker.stopEnvironment(envId, options);
  }

  rebuildEnvironment(envId: string): Promise<void> {
    return this.docker.rebuildEnvironment(envId);
  }

  serviceAction(
    envId: string,
    service: string,
    action: "start" | "stop" | "restart" | "rebuild",
  ): Promise<void> {
    return this.docker.serviceAction(envId, service, action);
  }

  listEnvContainers(envId: string): Promise<ListContainersResult> {
    return this.docker.listEnvContainers(envId);
  }

  getServiceLogs(
    envId: string,
    service: string,
    tail: number,
  ): Promise<ServiceLogsOk | ServiceLogsFail> {
    return this.docker.getServiceLogs(envId, service, tail);
  }

  subscribeLogs(envId: string, onChunk: LogSubscriber): () => void {
    return this.docker.subscribeLogs(envId, onChunk);
  }

  clearLogBuffer(envId: string): void {
    this.docker.clearLogBuffer(envId);
  }

  getLogBufferSnapshot(envId: string, maxChars?: number): string {
    return this.docker.getLogBufferSnapshot(envId, maxChars);
  }

  spawnLogProcess(
    envId: string,
  ): Promise<{ child: ChildProcess } | { error: string }> {
    return this.docker.spawnLogProcess(envId);
  }

  composeProjectName(envId: string): string {
    return this.docker.composeProjectName(envId);
  }
}
