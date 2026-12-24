import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { LifecycleRelayController } from "./lifecycle-relay.controller";
async function main() {
  const names = [
    "SAAS_MODE",
    "CLOUD_MANAGED_COMPUTE_ENABLED",
    "COMPUTE_LIFECYCLE_RELAY_SECRET",
    "MANAGED_FARGATE_CONNECTION_JSON",
  ];
  const previous = names.map((name) => process.env[name]);
  const secret = "fixture-only-not-a-real-relay-secret";
  const operator = {
    accountId: "123456789012",
    region: "eu-west-1",
    clusterArn: "arn:aws:ecs:eu-west-1:123456789012:cluster/fixture",
  };
  Object.assign(process.env, {
    SAAS_MODE: "true",
    CLOUD_MANAGED_COMPUTE_ENABLED: "true",
    COMPUTE_LIFECYCLE_RELAY_SECRET: secret,
    MANAGED_FARGATE_CONNECTION_JSON: JSON.stringify(operator),
  });
  try {
    const rows = new Map<string, { id: string; payloadHash: string }>();
    let unavailable = false;
    const controller = new LifecycleRelayController(
      { enabled: true } as never,
      {
        client: {
          computeLifecycleTransportProbe: {
            createMany: async ({ data }: { data: { id: string; payloadHash: string } }) => {
              if (unavailable) throw new Error("fixture DB unavailable");
              if (!rows.has(data.id)) rows.set(data.id, data);
            },
            findUniqueOrThrow: async ({ where }: { where: { id: string } }) => rows.get(where.id),
          },
        },
      } as never
    );
    const event = {
      id: "fixture-probe",
      source: "withvibe.lifecycle.probe",
      "detail-type": "WithVibe Lifecycle Transport Probe",
      account: operator.accountId,
      region: operator.region,
      detail: { clusterArn: operator.clusterArn },
    };
    const signed = (value: unknown) => {
      const payload = JSON.stringify(value);
      const timestamp = String(Date.now());
      return {
        payload,
        timestamp,
        signature: createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex"),
      };
    };
    await assert.rejects(() => controller.probe({ ...signed(event), signature: "0".repeat(64) }), /authentication/);
    await assert.rejects(() => controller.probe(signed({ ...event, account: "999999999999" })), /identity/);
    assert.equal(rows.size, 0);
    const envelope = signed(event);
    assert.deepEqual(await controller.probe(envelope), { id: event.id, durable: true, runtimeEvidence: false });
    await controller.probe(envelope);
    assert.equal(rows.size, 1, "Duplicates are durable/idempotent, never runtime observations");
    await assert.rejects(() => controller.probe(signed({ ...event, extra: "changed" })), /reused/);
    unavailable = true;
    await assert.rejects(() => controller.probe(signed({ ...event, id: "second" })), /unavailable/);
    process.env.CLOUD_MANAGED_COMPUTE_ENABLED = "false";
    await assert.rejects(() => controller.probe(envelope), /Not Found/);
    console.log(
      "Lifecycle transport probe checks passed: HMAC, exact operator target, durable dedup/conflicts, DB failure no ACK, OSS disabled, no runtime facts"
    );
  } finally {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
  }
}
void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
