import assert from "node:assert/strict";
import { providerFacts, runtimeInPeriod, assertByocDestination, type RuntimeIdentity } from "./runtime-observation";
import { RuntimeRecorder } from "./runtime-recorder";
import { managedUsageAmount, validateManagedRates } from "./managed-rate";

const date = (s: string) => new Date(s);
const periodStart = date("2026-10-01T00:00:00Z");
const periodEnd = date("2026-11-01T00:00:00Z");
const asOf = date("2026-11-02T00:00:00Z");
const usage = (startedAt: Date | null, stoppedAt: Date | null) =>
  runtimeInPeriod({ startedAt, stoppedAt, periodStart, periodEnd, asOf });

async function main() {
  // Across the month boundary, fractions are retained, and months partition
  // the interval exactly rather than each billing a rounded-up minute.
  const startedAt = date("2026-09-30T23:59:59.500Z");
  const stoppedAt = date("2026-10-01T00:00:30.500Z");
  const october = usage(startedAt, stoppedAt);
  const september = runtimeInPeriod({
    startedAt,
    stoppedAt,
    periodStart: date("2026-09-01T00:00:00Z"),
    periodEnd: periodStart,
    asOf,
  });
  assert.equal(october.milliseconds, 30500);
  assert.equal(october.minutes, 30500 / 60000);
  assert.equal(october.milliseconds + september.milliseconds, 31000);
  assert.equal(usage(date("2026-11-02"), null).milliseconds, 0);
  assert.equal(usage(null, stoppedAt).milliseconds, 0); // Failed before RUNNING.
  assert.equal(usage(date("2026-10-31T23:59:00Z"), null).milliseconds, 60000);
  assert.equal(usage(date("2026-10-31T23:59:00Z"), null).provisional, true);
  assert.equal(
    runtimeInPeriod({ startedAt, stoppedAt: null, periodStart, periodEnd, asOf, unresolvedSince: asOf }).unresolved,
    true
  );
  assert.throws(() => usage(stoppedAt, startedAt));
  assert.throws(() => providerFacts({ startedAt: new Date(NaN) }));
  assert.throws(() => providerFacts({ startedAt: stoppedAt, stoppedAt: startedAt }));
  assertByocDestination("byoc");
  assert.throws(() => assertByocDestination("managed"));
  assert.throws(() => assertByocDestination("unknown"));

  // Test inputs only: these are neither catalog defaults nor approved prices.
  const rate = {
    sizeId: "test",
    currency: "EUR",
    cpu: 256,
    memoryMiB: 512,
    microMinorPerMinute: "7",
    version: "test-1",
  };
  assert.deepEqual(managedUsageAmount("byoc", 60000), { numerator: "0", denominator: "60000" });
  assert.deepEqual(managedUsageAmount("managed", 30500, rate), { numerator: "213500", denominator: "60000" });
  assert.throws(() => managedUsageAmount("managed", 1));
  assert.throws(() => managedUsageAmount("managed", -1, rate));
  assert.throws(() => validateManagedRates([]));
  assert.throws(() => validateManagedRates([rate, rate]));
  for (const invalid of [
    { currency: "" },
    { microMinorPerMinute: "0" },
    { microMinorPerMinute: "0.5" },
    { cpu: -1 },
    { memoryMiB: 0 },
    { version: "" },
  ]) {
    assert.throws(() => validateManagedRates([{ ...rate, ...invalid }]));
  }

  // Exercise the real recorder, with an atomic in-memory delegate implementing
  // the insert / conditional update semantics used on Postgres. A live DB
  // concurrency/integration test is still a launch gate.
  const rows = new Map<string, Record<string, unknown>>();
  const delegate = {
    async createMany({ data }: { data: Record<string, unknown> }) {
      const taskArn = String(data.taskArn);
      if (!rows.has(taskArn))
        rows.set(taskArn, {
          providerCreatedAt: null,
          pullStartedAt: null,
          startedAt: null,
          stoppedAt: null,
          cpu: null,
          memory: null,
          unresolvedSince: null,
          ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)),
        });
    },
    async findUniqueOrThrow({ where }: { where: { taskArn: string } }) {
      return { ...rows.get(where.taskArn)! };
    },
    async updateMany({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) {
      const row = rows.get(String(where.taskArn));
      if (!row) return;
      for (const [key, value] of Object.entries(where)) {
        if (key === "taskArn") continue;
        if (value && typeof value === "object" && "lt" in value) {
          if (!(Number(row[key]) < Number(value.lt))) return;
        } else if (row[key] !== value) return;
      }
      Object.assign(row, data);
    },
  };
  const recorder = new RuntimeRecorder({ computeRuntimeObservation: delegate } as never);
  const identity: RuntimeIdentity = {
    envId: "e1",
    workspaceId: "w1",
    deploymentId: "d1",
    destination: "byoc",
    region: "test",
    clusterArn: "cluster",
    roleArn: "role",
    externalId: "external",
  };
  const previousFlag = process.env.COMPUTE_RUNTIME_OBSERVATIONS_ENABLED;
  try {
    delete process.env.COMPUTE_RUNTIME_OBSERVATIONS_ENABLED;
    await recorder.observe(identity, { taskArn: "t1", startedAt });
    assert.equal(rows.size, 0, "OSS default performs no ledger writes");
    process.env.COMPUTE_RUNTIME_OBSERVATIONS_ENABLED = "true";
    await Promise.all(Array.from({ length: 8 }, () => recorder.observe(identity, { taskArn: "t1", startedAt })));
    assert.equal(rows.size, 1, "duplicate task observations produce one interval");
    // New recorder simulates restart; late terminal event closes original row.
    const restarted = new RuntimeRecorder({ computeRuntimeObservation: delegate } as never);
    await restarted.observe(identity, { taskArn: "t1", startedAt, stoppedAt });
    await recorder.observe(identity, { taskArn: "t1" });
    assert.equal(rows.get("t1")!.startedAt, startedAt);
    assert.equal(rows.get("t1")!.stoppedAt, stoppedAt, "out-of-order sparse event cannot reopen task");
    await assert.rejects(() => recorder.observe({ ...identity, workspaceId: "wrong" }, { taskArn: "t1" }));
    await assert.rejects(() => recorder.observe(identity, { taskArn: "t1", startedAt: stoppedAt }));
    await recorder.observe(identity, { taskArn: "late-start", stoppedAt: startedAt });
    await assert.rejects(() => recorder.observe(identity, { taskArn: "late-start", startedAt: stoppedAt }));
    assert.equal(rows.get("late-start")!.startedAt, null, "invalid late start is rejected before write");
    await recorder.observe(identity, { taskArn: "t2", startedAt });
    await recorder.markUnresolved("t2");
    assert.ok(rows.get("t2")!.unresolvedSince);
    assert.equal(rows.get("t2")!.stoppedAt, null, "missing AWS history does not invent termination");
    assert.equal(rows.size, 3, "restart uses new task interval");
    await recorder.observe(identity, { taskArn: "t2", startedAt, stoppedAt });
    assert.equal(rows.get("t2")!.stoppedAt, stoppedAt);
    // Already-closed task never gains an unresolved flag.
    await recorder.markUnresolved("t1");
    assert.equal(rows.get("t1")!.unresolvedSince, null);
  } finally {
    if (previousFlag === undefined) delete process.env.COMPUTE_RUNTIME_OBSERVATIONS_ENABLED;
    else process.env.COMPUTE_RUNTIME_OBSERVATIONS_ENABLED = previousFlag;
  }
  console.log("Runtime recorder, period accounting, BYOC exclusion and rate contract checks passed.");
}
void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
