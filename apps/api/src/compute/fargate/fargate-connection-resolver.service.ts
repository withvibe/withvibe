import type { FargateDestination } from "@withvibe/db";
import { BadRequestException, Injectable } from "@nestjs/common";
import type { AwsComputeConnectionModel } from "@withvibe/db";
import { PrismaService } from "../../prisma/prisma.service";
import { AwsConnectionService } from "./aws-connection.service";
import { AwsClientsService } from "./aws-clients.service";
import { DescribeClustersCommand, type Task } from "@aws-sdk/client-ecs";
import { DescribeSubnetsCommand, DescribeSecurityGroupsCommand } from "@aws-sdk/client-ec2";
import { DescribeFileSystemsCommand, DescribeMountTargetsCommand } from "@aws-sdk/client-efs";
import { DescribeLogGroupsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { createHash } from "node:crypto";
import { isIP } from "node:net";

export interface ManagedFargateConnectionConfig {
  version: 1;
  configId: string;
  accountId: string;
  region: string;
  roleArn: string;
  externalId: string;
  clusterArn: string;
  subnetIds: string[];
  securityGroupId: string;
  logGroupName: string;
  additionalSecurityGroupIds?: string[];
  fileSystemId: string;
  taskExecutionRoleArn: string;
  taskRoleArn: string;
  assignPublicIp: "ENABLED";
  platformIngressCidrs: string[];
}
export type FargateResolvedConnection = AwsComputeConnectionModel & {
  destination: FargateDestination;
  operatorConfigId?: string;
  assignPublicIp?: "ENABLED";
  additionalSecurityGroupIds?: string[];
};

/** Pure validation only: it does not read credentials, assume roles, or verify deployed AWS. */
export function validateManagedFargateConnection(input: unknown): ManagedFargateConnectionConfig {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new BadRequestException("Managed operator connection configuration required");
  const c = input as Record<string, unknown>;
  if (
    c.version !== 1 ||
    typeof c.configId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(c.configId) ||
    typeof c.accountId !== "string" ||
    !/^\d{12}$/.test(c.accountId) ||
    typeof c.region !== "string" ||
    !/^[a-z]{2}(-[a-z]+)+-\d$/.test(c.region)
  )
    throw new BadRequestException("Invalid managed operator identity configuration");
  const role = new RegExp(`^arn:aws:iam::${c.accountId}:role/[\\w+=,.@/-]+$`);
  if (
    ![c.roleArn, c.taskExecutionRoleArn, c.taskRoleArn].every((value) => typeof value === "string" && role.test(value))
  )
    throw new BadRequestException("Managed role account mismatch");
  if (
    typeof c.clusterArn !== "string" ||
    !new RegExp(`^arn:aws:ecs:${c.region}:${c.accountId}:cluster/[A-Za-z0-9_-]+$`).test(c.clusterArn)
  )
    throw new BadRequestException("Managed cluster account or region mismatch");
  if (typeof c.externalId !== "string" || !/^[A-Za-z0-9+=,.@:/_-]{2,1224}$/.test(c.externalId))
    throw new BadRequestException("Managed external identity required");
  if (
    !Array.isArray(c.subnetIds) ||
    !c.subnetIds.length ||
    c.subnetIds.length > 16 ||
    !c.subnetIds.every((subnet) => typeof subnet === "string" && /^subnet-[a-f0-9]{8,17}$/.test(subnet)) ||
    new Set(c.subnetIds).size !== c.subnetIds.length
  )
    throw new BadRequestException("Managed subnet configuration required");
  if (
    typeof c.securityGroupId !== "string" ||
    !/^sg-[a-f0-9]{8,17}$/.test(c.securityGroupId) ||
    typeof c.fileSystemId !== "string" ||
    !/^fs-[a-f0-9]{8,17}$/.test(c.fileSystemId)
  )
    throw new BadRequestException("Managed security group and persistent EFS required");
  const additional = c.additionalSecurityGroupIds ?? [];
  if (
    !Array.isArray(additional) ||
    additional.length > 4 ||
    !additional.every((id) => typeof id === "string" && /^sg-[a-f0-9]{8,17}$/.test(id)) ||
    new Set([c.securityGroupId, ...additional]).size !== additional.length + 1
  )
    throw new BadRequestException("Invalid additional managed security groups");
  if (
    typeof c.logGroupName !== "string" ||
    !/^[A-Za-z0-9_./#-]{1,512}$/.test(c.logGroupName) ||
    c.assignPublicIp !== "ENABLED"
  )
    throw new BadRequestException("Managed log group and explicit supported network configuration required");
  if (
    !Array.isArray(c.platformIngressCidrs) ||
    !c.platformIngressCidrs.length ||
    c.platformIngressCidrs.length > 32 ||
    !c.platformIngressCidrs.every((value) => {
      if (typeof value !== "string") return false;
      const [ip, bits, extra] = value.split("/");
      return (
        extra === undefined && isIP(ip) === 4 && /^\d+$/.test(bits ?? "") && Number(bits) > 0 && Number(bits) <= 32
      );
    })
  )
    throw new BadRequestException("Explicit restricted platform ingress IPv4 CIDRs required");
  return Object.freeze({
    version: 1,
    configId: c.configId,
    accountId: c.accountId,
    region: c.region,
    roleArn: c.roleArn as string,
    externalId: c.externalId,
    clusterArn: c.clusterArn,
    subnetIds: [...c.subnetIds] as string[],
    securityGroupId: c.securityGroupId,
    ...(additional.length ? { additionalSecurityGroupIds: [...additional] as string[] } : {}),
    logGroupName: c.logGroupName,
    fileSystemId: c.fileSystemId,
    taskExecutionRoleArn: c.taskExecutionRoleArn as string,
    taskRoleArn: c.taskRoleArn as string,
    assignPublicIp: "ENABLED",
    platformIngressCidrs: [...c.platformIngressCidrs] as string[],
  });
}

@Injectable()
export class FargateConnectionResolverService {
  private verification: { fingerprint: string; verifiedAt: Date } | null = null;
  constructor(
    private readonly prisma: PrismaService,
    private readonly byoc: AwsConnectionService,
    private readonly aws: AwsClientsService
  ) {}

  verificationStatus() {
    const config = this.configuration();
    const matches =
      config &&
      this.verification?.fingerprint === this.fingerprint(config) &&
      Date.now() - this.verification.verifiedAt.getTime() < 5 * 60_000;
    return {
      configured: Boolean(config),
      verified: Boolean(matches),
      verifiedAt: matches ? this.verification!.verifiedAt : null,
      accountId: config?.accountId ?? null,
      region: config?.region ?? null,
      configId: config?.configId ?? null,
    };
  }

  /** Explicit read-only operator action. Never called by construction/readiness/OSS bootstrap. */
  async verifyConfiguration() {
    this.verification = null;
    const config = this.snapshotForCreation();
    const clients = this.aws.clientsFor(config);
    try {
      const [cluster, subnets, groups, filesystems, mounts, logs] = await Promise.all([
        clients.ecs.send(new DescribeClustersCommand({ clusters: [config.clusterArn] })),
        clients.ec2.send(new DescribeSubnetsCommand({ SubnetIds: config.subnetIds })),
        clients.ec2.send(
          new DescribeSecurityGroupsCommand({
            GroupIds: [config.securityGroupId, ...(config.additionalSecurityGroupIds ?? [])],
          })
        ),
        clients.efs.send(new DescribeFileSystemsCommand({ FileSystemId: config.fileSystemId })),
        clients.efs.send(new DescribeMountTargetsCommand({ FileSystemId: config.fileSystemId })),
        clients.logs.send(new DescribeLogGroupsCommand({ logGroupNamePrefix: config.logGroupName, limit: 50 })),
      ]);
      if (
        cluster.failures?.length ||
        cluster.clusters?.length !== 1 ||
        cluster.clusters[0].clusterArn !== config.clusterArn ||
        cluster.clusters[0].status !== "ACTIVE"
      )
        throw new Error("cluster_not_active");
      const networks = subnets.Subnets ?? [];
      const vpc = networks[0]?.VpcId;
      if (
        !vpc ||
        networks.length !== config.subnetIds.length ||
        networks.some(
          (subnet) =>
            subnet.OwnerId !== config.accountId ||
            subnet.VpcId !== vpc ||
            subnet.State !== "available" ||
            !config.subnetIds.includes(subnet.SubnetId ?? "")
        )
      )
        throw new Error("subnet_ownership_or_vpc_mismatch");
      const groupIds = [config.securityGroupId, ...(config.additionalSecurityGroupIds ?? [])];
      const verifiedGroups = groups.SecurityGroups ?? [];
      if (
        verifiedGroups.length !== groupIds.length ||
        new Set(verifiedGroups.map((group) => group.GroupId)).size !== groupIds.length ||
        verifiedGroups.some(
          (group) =>
            group.OwnerId !== config.accountId || group.VpcId !== vpc || !groupIds.includes(group.GroupId ?? "")
        )
      )
        throw new Error("security_group_ownership_or_vpc_mismatch");
      for (const group of verifiedGroups) {
        if (
          !group.IpPermissions?.length ||
          group.IpPermissions.some(
            (rule) =>
              rule.IpProtocol !== "tcp" ||
              !Number.isInteger(rule.FromPort) ||
              !Number.isInteger(rule.ToPort) ||
              (rule.FromPort ?? 0) < 1 ||
              (rule.ToPort ?? 0) > 65535 ||
              (rule.Ipv6Ranges?.length ?? 0) > 0 ||
              (rule.UserIdGroupPairs?.length ?? 0) > 0 ||
              (rule.PrefixListIds?.length ?? 0) > 0 ||
              !rule.IpRanges?.length ||
              rule.IpRanges.some((range) => !config.platformIngressCidrs.includes(range.CidrIp ?? ""))
          )
        )
          throw new Error("security_group_ingress_not_restricted_to_platform");
      }
      const fs = filesystems.FileSystems?.[0];
      if (
        filesystems.FileSystems?.length !== 1 ||
        fs?.FileSystemId !== config.fileSystemId ||
        fs.OwnerId !== config.accountId ||
        fs.LifeCycleState !== "available" ||
        fs.Encrypted !== true
      )
        throw new Error("persistent_efs_identity_or_encryption_mismatch");
      if (
        !mounts.MountTargets?.length ||
        mounts.MountTargets.some(
          (target) =>
            target.FileSystemId !== config.fileSystemId ||
            target.OwnerId !== config.accountId ||
            target.LifeCycleState !== "available"
        )
      )
        throw new Error("persistent_efs_mount_targets_unavailable");
      const mountSubnets = [
        ...new Set(
          mounts.MountTargets.map((mount) => mount.SubnetId).filter((subnet): subnet is string => Boolean(subnet))
        ),
      ];
      const mountNetworks = await clients.ec2.send(new DescribeSubnetsCommand({ SubnetIds: mountSubnets }));
      if (
        mountNetworks.Subnets?.length !== mountSubnets.length ||
        mountNetworks.Subnets.some((subnet) => subnet.OwnerId !== config.accountId || subnet.VpcId !== vpc)
      )
        throw new Error("persistent_efs_vpc_mismatch");
      if (!logs.logGroups?.some((group) => group.logGroupName === config.logGroupName))
        throw new Error("log_group_missing");
      if (this.fingerprint(this.snapshotForCreation()) !== this.fingerprint(config))
        throw new Error("operator_configuration_changed_during_verification");
      this.verification = { fingerprint: this.fingerprint(config), verifiedAt: new Date() };
      return this.verificationStatus();
    } catch (error) {
      const code =
        error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : "aws_readonly_verification_failed";
      throw new BadRequestException(`Managed AWS verification failed: ${code}`);
    }
  }

  private fingerprint(config: ManagedFargateConnectionConfig) {
    return createHash("sha256").update(JSON.stringify(config)).digest("hex");
  }

  configuration(): ManagedFargateConnectionConfig | null {
    const raw = process.env.MANAGED_FARGATE_CONNECTION_JSON;
    if (!raw) return null;
    try {
      return validateManagedFargateConnection(JSON.parse(raw));
    } catch {
      throw new BadRequestException("Managed operator connection configuration is invalid");
    }
  }

  snapshotForCreation(): ManagedFargateConnectionConfig {
    const config = this.configuration();
    if (!config) throw new BadRequestException("Managed operator connection is not configured");
    return config;
  }

  async forEnvironment(envId: string): Promise<FargateResolvedConnection> {
    const env = await this.prisma.client.env.findUniqueOrThrow({ where: { id: envId } });
    if (env.computeTarget !== "fargate") throw new BadRequestException("Environment is not Fargate");
    if (env.fargateDestination === "byoc")
      return { ...(await this.byoc.getVerified(env.workspaceId)), destination: "byoc" };
    if (env.fargateDestination !== "managed") throw new BadRequestException("Unknown Fargate destination");
    // Immutable operator-only creation snapshot owns role, cluster, network and EFS for env lifetime.
    // Never fall back to a customer AWS connection or current config for existing managed data.
    const config = validateManagedFargateConnection(
      (env as typeof env & { fargateManagedConnection?: unknown }).fargateManagedConnection
    );
    return operatorConnectionForWorkspace(config, env.workspaceId);
  }
}

export function operatorConnectionForWorkspace(
  config: ManagedFargateConnectionConfig,
  workspaceId: string
): FargateResolvedConnection {
  return {
    // Structural execution connection, not an AwsComputeConnection database row or AWS verification.
    id: `operator:${config.configId}`,
    workspaceId,
    externalId: config.externalId,
    roleArn: config.roleArn,
    region: config.region,
    clusterArn: config.clusterArn,
    subnetIds: JSON.stringify(config.subnetIds),
    securityGroupId: config.securityGroupId,
    logGroupName: config.logGroupName,
    fileSystemId: config.fileSystemId,
    taskExecutionRoleArn: config.taskExecutionRoleArn,
    taskRoleArn: config.taskRoleArn,
    status: "operator-configured",
    lastError: null,
    lastVerifiedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    destination: "managed",
    operatorConfigId: config.configId,
    assignPublicIp: config.assignPublicIp,
    additionalSecurityGroupIds: config.additionalSecurityGroupIds,
  };
}

export function taskBelongsToConnection(task: Task, connection: FargateResolvedConnection): boolean {
  const destination = task.tags?.find((tag) => tag.key === "withvibe-destination")?.value;
  if (connection.destination === "byoc") return destination === undefined || destination === "byoc";
  return (
    destination === "managed" &&
    task.tags?.find((tag) => tag.key === "withvibe-workspace")?.value === connection.workspaceId &&
    task.tags?.find((tag) => tag.key === "withvibe-managed-config")?.value === connection.operatorConfigId
  );
}
