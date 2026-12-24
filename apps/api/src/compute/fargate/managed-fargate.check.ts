import assert from "node:assert/strict";
import {
  FargateConnectionResolverService,
  validateManagedFargateConnection,
  operatorConnectionForWorkspace,
  taskBelongsToConnection,
} from "./fargate-connection-resolver.service";
import { bindManagedFargateResources } from "./managed-fargate-resources";
import { DescribeClustersCommand } from "@aws-sdk/client-ecs";
import { DescribeSubnetsCommand, DescribeSecurityGroupsCommand } from "@aws-sdk/client-ec2";
import { DescribeFileSystemsCommand, DescribeMountTargetsCommand } from "@aws-sdk/client-efs";
import { DescribeLogGroupsCommand } from "@aws-sdk/client-cloudwatch-logs";

// Local fabricated identities only. No credentials, SDK networking or resources.
const config = {
  version: 1,
  configId: "operatorfixture",
  accountId: "123456789012",
  region: "eu-west-1",
  roleArn: "arn:aws:iam::123456789012:role/operator",
  externalId: "fixture-external-id",
  clusterArn: "arn:aws:ecs:eu-west-1:123456789012:cluster/fixture",
  subnetIds: ["subnet-12345678"],
  securityGroupId: "sg-12345678",
  logGroupName: "/fixture/compute",
  fileSystemId: "fs-12345678",
  taskExecutionRoleArn: "arn:aws:iam::123456789012:role/execution",
  taskRoleArn: "arn:aws:iam::123456789012:role/task",
  assignPublicIp: "ENABLED",
  platformIngressCidrs: ["192.0.2.5/32"],
};

async function main() {
  const validated = validateManagedFargateConnection(config);
  assert.equal(validated.accountId, config.accountId);
  for (const change of [
    { accountId: "111111111111" },
    { region: "eu-west-2" },
    { roleArn: "arn:aws:iam::111111111111:role/customer" },
    { taskRoleArn: "arn:aws:iam::111111111111:role/customer" },
    { fileSystemId: null },
    { subnetIds: [] },
    { assignPublicIp: undefined },
    { platformIngressCidrs: ["0.0.0.0/0"] },
    { platformIngressCidrs: [] },
    { platformIngressCidrs: ["notanip/32"] },
    { externalId: "" },
    { additionalSecurityGroupIds: [config.securityGroupId] },
    { additionalSecurityGroupIds: ["sg-abcdef12", "sg-abcdef12"] },
    { additionalSecurityGroupIds: ["not-a-group"] },
    { additionalSecurityGroupIds: ["sg-00000001", "sg-00000002", "sg-00000003", "sg-00000004", "sg-00000005"] },
  ])
    assert.throws(() => validateManagedFargateConnection({ ...config, ...change }));
  const connection = operatorConnectionForWorkspace(validated, "workspace1");
  const extraConfig = validateManagedFargateConnection({ ...config, additionalSecurityGroupIds: ["sg-abcdef12"] });
  assert.deepEqual(operatorConnectionForWorkspace(extraConfig, "workspace1").additionalSecurityGroupIds, [
    "sg-abcdef12",
  ]);
  assert.equal(connection.additionalSecurityGroupIds, undefined, "existing single-group configs stay compatible");
  const task = {
    tags: [
      { key: "withvibe-workspace", value: "workspace1" },
      { key: "withvibe-destination", value: "managed" },
      { key: "withvibe-managed-config", value: config.configId },
    ],
  };
  assert.equal(taskBelongsToConnection(task, connection), true);
  assert.equal(taskBelongsToConnection(task, { ...connection, workspaceId: "workspace2" }), false);
  assert.equal(taskBelongsToConnection(task, { ...connection, operatorConfigId: "other" }), false);
  assert.equal(taskBelongsToConnection({ tags: [] }, connection), false);
  assert.equal(taskBelongsToConnection(task, { ...connection, destination: "byoc" }), false);
  assert.equal(
    taskBelongsToConnection({ tags: [] }, { ...connection, destination: "byoc" }),
    true,
    "legacy BYOC tags remain compatible"
  );

  const grant = { reservationId: "reservation", sizeId: "test-only", cpu: 256, memoryMiB: 512, rateSnapshot: {} };
  const definition = { cpu: "4096", memory: "8192", containerDefinitions: [{ name: "app", memoryReservation: 128 }] };
  bindManagedFargateResources(definition, grant);
  assert.equal(definition.cpu, "256");
  assert.equal(definition.memory, "512", "Compose cannot increase admitted managed resources");
  assert.throws(() => bindManagedFargateResources({ containerDefinitions: [{ memory: 1024 }] }, grant));
  assert.throws(() => bindManagedFargateResources({ containerDefinitions: [{ cpu: 200 }, { cpu: 200 }] }, grant));
  assert.throws(() =>
    bindManagedFargateResources(
      { containerDefinitions: [{ memoryReservation: 300 }, { memoryReservation: 300 }] },
      grant
    )
  );
  assert.throws(() => bindManagedFargateResources({ containerDefinitions: [{ cpu: NaN }] }, grant));
  assert.throws(() => bindManagedFargateResources({ containerDefinitions: [{ memory: -1 }] }, grant));
  const byoc = { cpu: "1024", memory: "2048" };
  bindManagedFargateResources(byoc);
  assert.deepEqual(byoc, { cpu: "1024", memory: "2048" });

  let customerReads = 0;
  let awsReads = 0;
  let insecure = false;
  let wrongVpc = false;
  let insecureExtra = false;
  let env = {
    id: "env",
    workspaceId: "workspace1",
    computeTarget: "fargate",
    fargateDestination: "managed",
    fargateManagedConnection: config,
  };
  const send = async (command: unknown) => {
    awsReads++;
    if (command instanceof DescribeClustersCommand)
      return { clusters: [{ clusterArn: config.clusterArn, status: "ACTIVE" }] };
    if (command instanceof DescribeSubnetsCommand)
      return {
        Subnets: [
          { SubnetId: config.subnetIds[0], OwnerId: config.accountId, VpcId: "vpc-fixture", State: "available" },
        ],
      };
    if (command instanceof DescribeSecurityGroupsCommand)
      return {
        SecurityGroups: command.input.GroupIds!.map((GroupId) => ({
          GroupId,
          OwnerId: config.accountId,
          VpcId: wrongVpc ? "vpc-other" : "vpc-fixture",
          IpPermissions: [
            {
              IpProtocol: "tcp",
              FromPort: 7777,
              ToPort: 7777,
              IpRanges: [
                {
                  CidrIp:
                    insecure || (insecureExtra && GroupId !== config.securityGroupId)
                      ? "0.0.0.0/0"
                      : config.platformIngressCidrs[0],
                },
              ],
            },
          ],
        })),
      };
    if (command instanceof DescribeFileSystemsCommand)
      return {
        FileSystems: [
          {
            FileSystemId: config.fileSystemId,
            OwnerId: config.accountId,
            Encrypted: true,
            LifeCycleState: "available",
          },
        ],
      };
    if (command instanceof DescribeMountTargetsCommand)
      return {
        MountTargets: [
          {
            FileSystemId: config.fileSystemId,
            OwnerId: config.accountId,
            SubnetId: config.subnetIds[0],
            LifeCycleState: "available",
          },
        ],
      };
    if (command instanceof DescribeLogGroupsCommand) return { logGroups: [{ logGroupName: config.logGroupName }] };
    throw new Error("unexpected SDK command");
  };
  const resolver = new FargateConnectionResolverService(
    { client: { env: { findUniqueOrThrow: async () => env } } } as never,
    {
      getVerified: async () => {
        customerReads++;
        return { ...connection, roleArn: "customer-role" };
      },
    } as never,
    { clientsFor: () => ({ ecs: { send }, ec2: { send }, efs: { send }, logs: { send } }) } as never
  );
  const prior = process.env.MANAGED_FARGATE_CONNECTION_JSON;
  try {
    process.env.MANAGED_FARGATE_CONNECTION_JSON = JSON.stringify(config);
    assert.equal(resolver.verificationStatus().verified, false);
    assert.equal(awsReads, 0, "readiness is pure and never reads credentials or AWS");
    const resolved = await resolver.forEnvironment("env");
    assert.equal(resolved.roleArn, config.roleArn);
    assert.equal(customerReads, 0, "managed never reads customer account connection");
    process.env.MANAGED_FARGATE_CONNECTION_JSON = JSON.stringify({
      ...config,
      roleArn: "arn:aws:iam::123456789012:role/newoperator",
    });
    assert.equal(
      (await resolver.forEnvironment("env")).roleArn,
      config.roleArn,
      "existing managed environment uses pinned snapshot"
    );
    process.env.MANAGED_FARGATE_CONNECTION_JSON = JSON.stringify(config);
    assert.equal((await resolver.verifyConfiguration()).verified, true);
    process.env.MANAGED_FARGATE_CONNECTION_JSON = JSON.stringify(extraConfig);
    assert.equal((await resolver.verifyConfiguration()).verified, true, "all additional groups are read and validated");
    insecureExtra = true;
    await assert.rejects(resolver.verifyConfiguration(), /security_group_ingress_not_restricted/);
    assert.equal(
      resolver.verificationStatus().verified,
      false,
      "one insecure secondary group rejects the entire connection"
    );
    insecureExtra = false;
    process.env.MANAGED_FARGATE_CONNECTION_JSON = JSON.stringify(config);
    assert.ok(awsReads > 0, "only explicit operator verification invokes injected AWS reads");
    insecure = true;
    await assert.rejects(resolver.verifyConfiguration(), /security_group_ingress_not_restricted/);
    assert.equal(resolver.verificationStatus().verified, false, "failed verification clears prior success");
    insecure = false;
    wrongVpc = true;
    await assert.rejects(resolver.verifyConfiguration(), /vpc_mismatch/);
    wrongVpc = false;
    env = { ...env, fargateManagedConnection: null as never };
    await assert.rejects(resolver.forEnvironment("env"));
    assert.equal(customerReads, 0, "missing managed snapshot never falls back to BYOC");
    env = { ...env, fargateDestination: "byoc" };
    assert.equal((await resolver.forEnvironment("env")).destination, "byoc");
    assert.equal(customerReads, 1);
  } finally {
    if (prior === undefined) delete process.env.MANAGED_FARGATE_CONNECTION_JSON;
    else process.env.MANAGED_FARGATE_CONNECTION_JSON = prior;
  }
  console.log(
    "Managed Fargate checks passed: operator identity, pinned routing, BYOC isolation, task tenant/config tags, admitted resource bounds, explicit readonly verification, VPC/ingress/EFS validation (no network)"
  );
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
