import assert from "node:assert/strict";
import { FargateDriver } from "./fargate.driver";

async function scenario(winner: "none" | "new-start" | "new-rebuild" | "status-only") {
  const row = {
    fargateTaskArn: "old-task" as string | null,
    fargatePublicIp: "old-ip" as string | null,
    fargateBridgeCert: "old-cert" as string | null,
    containerStatus: "running",
    containerError: null as string | null,
  };
  let generation = 10;
  let locked = false;
  const events: string[] = [];
  const tx = {
    $queryRaw: async (parts: TemplateStringsArray) => {
      assert.equal(locked, true);
      assert.ok(parts.join("").includes("FOR UPDATE"));
      events.push("lock");
      return [{ id: "env" }];
    },
    env: {
      findUnique: async () => ({ ...row }),
      update: async ({ data }: { data: Partial<typeof row> }) => {
        assert.equal(locked, true);
        Object.assign(row, data);
        events.push("error-state");
        return row;
      },
    },
    computeEnvLifecycle: { findUnique: async () => ({ generation }) },
  };
  const driver = Object.create(FargateDriver.prototype) as FargateDriver;
  Object.assign(driver, {
    prisma: {
      client: {
        computeEnvLifecycle: tx.computeEnvLifecycle,
        $transaction: async (callback: (value: typeof tx) => Promise<unknown>) => {
          locked = true;
          try {
            return await callback(tx);
          } finally {
            locked = false;
          }
        },
      },
    },
    lifecycle: {
      enabled: true,
      journal: {
        requestStop: async () => {
          generation++;
        },
      },
    },
    assertDestination: async () => {},
    preflightManaged: async () => {},
    setStatus: async (_envId: string, status: string) => {
      row.containerStatus = status;
    },
    stopBg: async () => {
      row.fargateTaskArn = null;
      row.fargatePublicIp = null;
      row.fargateBridgeCert = null;
      events.push("old-stopped");
    },
    admitManaged: async () => {
      // Another action wins AFTER cleanup but BEFORE fresh admission returns.
      if (winner !== "none") {
        if (winner !== "status-only") generation++;
        row.containerStatus = winner === "new-rebuild" ? "building" : "starting";
        row.fargateTaskArn = "new-task";
        row.fargatePublicIp = "new-ip";
        row.fargateBridgeCert = "new-cert";
      }
      throw new Error("fresh budget admission denied");
    },
    logger: {
      error: () => {
        events.push("error-log");
      },
    },
    logBuffer: { push: () => {} },
  });
  await driver.rebuildEnvironment("env");
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { row, events };
}

async function main() {
  const failed = await scenario("none");
  assert.equal(failed.row.containerStatus, "error");
  assert.match(failed.row.containerError ?? "", /fresh budget admission denied/);
  assert.deepEqual(
    failed.events,
    ["old-stopped", "lock", "error-log", "error-state"],
    "current rebuild failure is persisted under Env lock"
  );
  for (const winner of ["new-start", "new-rebuild", "status-only"] as const) {
    const newer = await scenario(winner);
    assert.equal(newer.row.containerStatus, winner === "new-rebuild" ? "building" : "starting");
    assert.equal(newer.row.containerError, null);
    assert.equal(newer.row.fargateTaskArn, "new-task");
    assert.equal(newer.row.fargatePublicIp, "new-ip");
    assert.equal(newer.row.fargateBridgeCert, "new-cert");
    assert.deepEqual(
      newer.events,
      ["old-stopped", "lock"],
      "superseded rebuild cannot mark winning start/rebuild errored"
    );
  }
  console.log(
    "Fargate outer rebuild race checks passed: post-cleanup new start/new generation preserved, current failure guarded by Env lock (mock DB/AWS only)"
  );
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
