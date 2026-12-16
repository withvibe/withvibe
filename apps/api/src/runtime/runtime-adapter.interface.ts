import type { ChildProcess } from "child_process";

export type ContainerInfo = {
  id: string;
  name: string;
  service: string;
  status: string;
  image: string;
  health: "healthy" | "starting" | "unhealthy" | "none";
};

export type ListContainersResult = {
  containers: ContainerInfo[];
  serviceReady: boolean;
};

export type ServiceLogsOk = {
  ok: true;
  text: string;
  service: string;
  containerIds: string[];
};

export type ServiceLogsFail = {
  ok: false;
  error: string;
  knownServices: string[];
};

export type LogSubscriber = (chunk: string) => void;

export interface RuntimeAdapter {
  startEnvironment(envId: string): Promise<void>;

  stopEnvironment(
    envId: string,
    options?: { purgeVolumes?: boolean },
  ): Promise<void>;

  rebuildEnvironment(envId: string): Promise<void>;

  serviceAction(
    envId: string,
    service: string,
    action: "start" | "stop" | "restart" | "rebuild",
  ): Promise<void>;

  listEnvContainers(envId: string): Promise<ListContainersResult>;

  getServiceLogs(
    envId: string,
    service: string,
    tail: number,
  ): Promise<ServiceLogsOk | ServiceLogsFail>;

  subscribeLogs(envId: string, onChunk: LogSubscriber): () => void;

  clearLogBuffer(envId: string): void;

  getLogBufferSnapshot(envId: string, maxChars?: number): string;

  spawnLogProcess(
    envId: string,
  ): Promise<{ child: ChildProcess } | { error: string }>;

  composeProjectName(envId: string): string;
}
