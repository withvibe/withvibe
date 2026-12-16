import { DockerRuntimeAdapter } from "../docker-runtime.adapter";

describe("DockerRuntimeAdapter", () => {
  const mockDocker = {
    startEnvironment: jest.fn().mockResolvedValue(undefined),
    stopEnvironment: jest.fn().mockResolvedValue(undefined),
    rebuildEnvironment: jest.fn().mockResolvedValue(undefined),
    serviceAction: jest.fn().mockResolvedValue(undefined),
    listEnvContainers: jest
      .fn()
      .mockResolvedValue({ containers: [], serviceReady: false }),
    getServiceLogs: jest
      .fn()
      .mockResolvedValue({ ok: true, text: "", service: "api", containerIds: [] }),
    subscribeLogs: jest.fn().mockReturnValue(() => {}),
    clearLogBuffer: jest.fn(),
    getLogBufferSnapshot: jest.fn().mockReturnValue(""),
    spawnLogProcess: jest.fn().mockResolvedValue({ error: "mock" }),
    composeProjectName: jest.fn().mockReturnValue("withvibe-abc"),
  } as any;

  let adapter: DockerRuntimeAdapter;

  beforeEach(() => {
    jest.clearAllMocks();
    adapter = new DockerRuntimeAdapter(mockDocker);
  });

  it("delegates startEnvironment to DockerService", async () => {
    await adapter.startEnvironment("env-1");
    expect(mockDocker.startEnvironment).toHaveBeenCalledWith("env-1");
  });

  it("delegates stopEnvironment with options", async () => {
    await adapter.stopEnvironment("env-1", { purgeVolumes: true });
    expect(mockDocker.stopEnvironment).toHaveBeenCalledWith("env-1", {
      purgeVolumes: true,
    });
  });

  it("delegates rebuildEnvironment", async () => {
    await adapter.rebuildEnvironment("env-1");
    expect(mockDocker.rebuildEnvironment).toHaveBeenCalledWith("env-1");
  });

  it("delegates serviceAction", async () => {
    await adapter.serviceAction("env-1", "api", "restart");
    expect(mockDocker.serviceAction).toHaveBeenCalledWith(
      "env-1",
      "api",
      "restart"
    );
  });

  it("delegates listEnvContainers", async () => {
    const result = await adapter.listEnvContainers("env-1");
    expect(result).toEqual({ containers: [], serviceReady: false });
  });

  it("delegates composeProjectName", () => {
    expect(adapter.composeProjectName("env-1")).toBe("withvibe-abc");
  });
});
