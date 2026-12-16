import { envNamespace, ENV_NS_PREFIX } from "../k8s/namespace-provisioner";

describe("namespace-provisioner", () => {
  describe("envNamespace", () => {
    it("produces a valid K8s namespace name", () => {
      const ns = envNamespace("MyEnv-123");
      expect(ns).toBe(`${ENV_NS_PREFIX}myenv-123`);
    });

    it("strips invalid characters", () => {
      const ns = envNamespace("env_with.dots!and@special");
      expect(ns).toBe(`${ENV_NS_PREFIX}envwithdotsandspecial`);
    });

    it("lowercases everything", () => {
      const ns = envNamespace("ENV-ABC");
      expect(ns).toBe(`${ENV_NS_PREFIX}env-abc`);
    });
  });
});
