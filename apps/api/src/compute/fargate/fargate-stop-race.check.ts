import assert from "node:assert/strict";
import { FargateDriver } from "./fargate.driver";

type Row = {
  workspaceId: string;
  fargateTaskArn: string | null;
  fargatePublicIp: string | null;
  fargateBridgeCert: string | null;
  containerStatus: string;
  containerError: string | null;
};
function fixture() {
  const row: Row = {
    workspaceId: "workspace",
    fargateTaskArn: "task-old",
    fargatePublicIp: "old-ip",
    fargateBridgeCert: "old-cert",
    containerStatus: "stopping",
    containerError: null,
  };
  let generation = 1;
  let locked = false;
  let tail = Promise.resolve();
  let onDescribe = async () => {};
  let onStop = async () => {};
  let onRemove = async () => {};
  const events: string[] = [];
  const delegate = {
    findUnique: async () => ({ ...row }),
    update: async ({ data }: { data: Partial<Row> }) => {
      assert.equal(locked, true, "cleanup/status mutation must hold Env row lock");
      Object.assign(row, data);
      events.push("update");
      return { ...row };
    },
  };
  const tx = {
    env: delegate,
    computeEnvLifecycle: { findUnique: async () => ({ generation }) },
    $queryRaw: async (parts: TemplateStringsArray) => {
      assert.ok(parts.join("").includes("FOR UPDATE"));
      assert.equal(locked, true);
      events.push("row-lock");
      return [{ id: "env" }];
    },
  };
  const transaction = async <T>(callback: (client: typeof tx) => Promise<T>) => {
    const previous = tail;
    let release = () => {};
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    locked = true;
    try {
      return await callback(tx);
    } finally {
      locked = false;
      release();
    }
  };
  const driver = Object.create(FargateDriver.prototype) as FargateDriver;
  Object.assign(driver, {
    prisma: { client: { env: delegate, computeEnvLifecycle: tx.computeEnvLifecycle, $transaction: transaction } },
    lifecycle: { enabled: true },
    logger: {
      error: () => {
        events.push("error-log");
      },
      warn: () => {},
    },
    logBuffer: { push: () => {} },
    connections: { forEnvironment: async () => ({}) },
    clients: () => ({
      ecs: {
        send: async () => {
          await onStop();
          return {};
        },
      },
    }),
    describeTask: async () => {
      await onDescribe();
      return { stoppedAt: new Date() };
    },
    traefik: {
      removeEnvRoutes: async () => {
        assert.equal(locked, true, "routes must be removed while holding row lock");
        events.push("remove-route");
        await onRemove();
      },
    },
    efs: {
      deleteForEnv: async () => {
        events.push("purge");
        return 1;
      },
    },
  });
  return {
    row,
    events,
    transaction,
    driver,
    generation: () => generation,
    onDescribe: (callback: () => Promise<void>) => {
      onDescribe = callback;
    },
    onStop: (callback: () => Promise<void>) => {
      onStop = callback;
    },
    onRemove: (callback: () => Promise<void>) => {
      onRemove = callback;
    },
    replace: () => {
      Object.assign(row, {
        fargateTaskArn: "task-new",
        fargatePublicIp: "new-ip",
        fargateBridgeCert: "new-cert",
        containerStatus: "running",
      });
      generation++;
    },
    advanceGeneration: () => {
      generation++;
      row.containerStatus = "starting";
    },
    stop: (options: { silent?: boolean; purgeVolumes?: boolean } = {}) =>
      (driver as unknown as { stopBg(id: string, options: unknown): Promise<void> }).stopBg("env", {
        ...options,
        waitForTermination: true,
      }),
  };
}

async function main() {
  let f = fixture();
  await f.stop();
  assert.equal(f.row.fargateTaskArn, null);
  assert.equal(f.row.fargatePublicIp, null);
  assert.equal(f.row.fargateBridgeCert, null);
  assert.equal(f.row.containerStatus, "stopped");
  assert.deepEqual(f.events, ["row-lock", "remove-route", "update"]);

  f = fixture();
  f.row.containerStatus = "building";
  await f.stop({ silent: true });
  assert.equal(f.row.fargateTaskArn, null);
  assert.equal(f.row.containerStatus, "building", "silent rebuild keeps its building status");

  f = fixture();
  f.onDescribe(async () => {
    f.replace();
  });
  await f.stop({ purgeVolumes: true });
  assert.equal(f.row.fargateTaskArn, "task-new");
  assert.equal(f.row.fargatePublicIp, "new-ip");
  assert.equal(f.row.fargateBridgeCert, "new-cert");
  assert.equal(f.row.containerStatus, "running");
  assert.deepEqual(
    f.events,
    ["row-lock"],
    "old stop cannot remove replacement route, purge persistence or change state"
  );

  f = fixture();
  f.onDescribe(async () => {
    f.replace();
  });
  await assert.rejects(f.stop({ silent: true }), /superseded/);
  assert.equal(f.row.containerStatus, "running");
  assert.equal(f.events.includes("remove-route"), false, "superseded rebuild cannot continue into fresh admission");

  f = fixture();
  f.onDescribe(async () => {
    f.advanceGeneration();
  });
  await f.stop();
  assert.equal(f.row.fargateTaskArn, "task-old");
  assert.equal(f.row.containerStatus, "starting");
  assert.deepEqual(f.events, ["row-lock"], "new generation is protected before replacement pointer publishes");

  f = fixture();
  f.onStop(async () => {
    f.replace();
    throw new Error("late old StopTask failure");
  });
  await assert.rejects(f.stop(), /late old StopTask failure/);
  assert.equal(f.row.containerStatus, "running");
  assert.equal(f.row.fargateTaskArn, "task-new");
  assert.equal(f.events.includes("error-log"), false, "late failure cannot mark new task errored");

  f = fixture();
  f.onStop(async () => {
    throw new Error("current StopTask failure");
  });
  await assert.rejects(f.stop(), /current StopTask failure/);
  assert.equal(f.row.containerStatus, "error");
  assert.equal(f.row.fargateTaskArn, "task-old", "failed stop retains resource identity for recovery");

  f = fixture();
  let cleanupEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    cleanupEntered = resolve;
  });
  let releaseCleanup = () => {};
  const release = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  f.onRemove(async () => {
    cleanupEntered();
    await release;
  });
  const stopping = f.stop();
  await entered;
  let newStartEntered = false;
  const starting = f.transaction(async () => {
    newStartEntered = true;
    f.replace();
    f.events.push("publish-new-route");
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(newStartEntered, false, "new launch cannot interleave with locked cleanup");
  releaseCleanup();
  await Promise.all([stopping, starting]);
  assert.equal(f.row.fargateTaskArn, "task-new");
  assert.equal(f.row.containerStatus, "running");
  assert.ok(f.events.indexOf("update") < f.events.indexOf("publish-new-route"));
  console.log(
    "Fargate stop race checks passed: locked route/pointer/status cleanup, replacement task and generation protection, late failure guard, silent rebuild, serialized new start (mock DB/AWS only)"
  );
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
