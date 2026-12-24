import assert from "node:assert/strict";
import { FargateDriver } from "./fargate.driver";

async function main() {
  const events: string[] = [];
  let destination = "managed";
  let admitted = true;
  let active = false;
  let failGeneration = false;
  const grant = {
    reservationId: "fixture-reserve",
    sizeId: "fixture-size",
    cpu: 256,
    memoryMiB: 512,
    rateSnapshot: {},
  };
  // Exercise public entrypoints with injected lifecycle boundaries, no AWS/network/database.
  const driver = Object.create(FargateDriver.prototype) as FargateDriver;
  Object.assign(driver, {
    prisma: {
      client: {
        env: { findUniqueOrThrow: async () => ({ fargateDestination: destination }) },
        computeEnvLifecycle: { findUnique: async () => ({ generation: 1 }) },
      },
    },
    lifecycle: {
      enabled: true,
      journal: {
        hasActiveLaunch: async () => active,
        beginStart: async () => {
          events.push("generation");
          if (failGeneration) throw new Error("generation failed");
          return 1;
        },
        requestStop: async () => {
          events.push("request-stop");
        },
      },
    },
    managedAdmission: {
      preflight: async ({ operation }: { operation: string }) => {
        events.push(`preflight:${operation}`);
        if (!admitted) throw new Error("admission blocked");
      },
      admit: async ({ operation }: { operation: string }) => {
        events.push(`admit:${operation}`);
        if (!admitted) throw new Error("admission blocked");
        return grant;
      },
      cancelBeforeLaunch: async () => {
        events.push("release-unbound");
      },
    },
    setStatus: async (_envId: string, status: string) => {
      events.push(`status:${status}`);
    },
    startBg: async (_envId: string, _generation: number, selected?: unknown) => {
      events.push(selected === grant ? "start:managed" : "start:byoc");
    },
    stopBg: async (_envId: string, options: { waitForTermination?: boolean; purgeVolumes?: boolean }) => {
      assert.equal(options.waitForTermination, true);
      assert.notEqual(options.purgeVolumes, true);
      events.push("stop-confirmed");
    },
  });
  admitted = false;
  await assert.rejects(driver.startEnvironment("env"), /admission blocked/);
  assert.deepEqual(events, ["admit:start"], "denied start causes no state change/provider work");
  events.length = 0;
  await assert.rejects(driver.rebuildEnvironment("env"), /admission blocked/);
  assert.deepEqual(events, ["preflight:rebuild"], "denied rebuild does not stop existing task");
  events.length = 0;
  admitted = true;
  await driver.startEnvironment("env");
  assert.deepEqual(events, ["admit:start", "status:starting", "generation", "start:managed"]);
  events.length = 0;
  active = true;
  await assert.rejects(driver.startEnvironment("env"), /launch is still active/);
  assert.deepEqual(events, [], "unresolved existing launch cannot reserve/start another task");
  active = false;
  failGeneration = true;
  await assert.rejects(driver.startEnvironment("env"), /generation failed/);
  assert.equal(events.at(-1), "release-unbound", "prelaunch failure releases only unbound reservation");
  failGeneration = false;
  events.length = 0;
  await driver.rebuildEnvironment("env");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [
    "preflight:rebuild",
    "status:building",
    "request-stop",
    "stop-confirmed",
    "admit:rebuild",
    "generation",
    "start:managed",
  ]);
  events.length = 0;
  destination = "byoc";
  await driver.startEnvironment("env");
  assert.deepEqual(events, ["status:starting", "generation", "start:byoc"], "BYOC never invokes commercial admission");
  console.log(
    "Fargate admission entrypoint checks passed: denied start/rebuild, active launch, reserve-before-effects, unbound failure release, confirmed rebuild stop, BYOC bypass (no network)"
  );
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
