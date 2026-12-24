import type { FargateDestination } from "@withvibe/db";

/** Commercial contracts only. No module registration or live billing yet. */
export interface ManagedRate {
  sizeId: string;
  currency: string;
  cpu: number;
  memoryMiB: number;
  // Integer micro-units of the currency's minor unit, per minute.
  microMinorPerMinute: string;
  version: string;
}

export function validateManagedRates(input: unknown): ManagedRate[] {
  if (!Array.isArray(input) || input.length === 0) throw new Error("A managed rate catalog is required");
  const seen = new Set<string>();
  return input.map((value: unknown) => {
    if (!value || typeof value !== "object") throw new Error("Invalid managed rate");
    const rate = value as ManagedRate;
    if (typeof rate.sizeId !== "string" || !rate.sizeId.trim() || seen.has(rate.sizeId))
      throw new Error("Duplicate or missing size ID");
    seen.add(rate.sizeId);
    if (typeof rate.currency !== "string" || !/^[A-Z]{3}$/.test(rate.currency))
      throw new Error("Currency must be explicitly configured");
    if (
      !Number.isSafeInteger(rate.cpu) ||
      rate.cpu <= 0 ||
      !Number.isSafeInteger(rate.memoryMiB) ||
      rate.memoryMiB <= 0
    )
      throw new Error("Invalid resource size");
    if (!supportedManagedSize(rate.cpu, rate.memoryMiB)) throw new Error("Unsupported managed Fargate CPU/memory pair");
    if (typeof rate.microMinorPerMinute !== "string" || !/^[1-9][0-9]*$/.test(rate.microMinorPerMinute))
      throw new Error("Invalid rate precision");
    if (typeof rate.version !== "string" || !rate.version.trim()) throw new Error("A rate version is required");
    return {
      sizeId: rate.sizeId,
      currency: rate.currency,
      cpu: rate.cpu,
      memoryMiB: rate.memoryMiB,
      microMinorPerMinute: rate.microMinorPerMinute,
      version: rate.version,
    };
  });
}

/** Supported subset of AWS Linux Fargate sizes, matching the current driver.
 * https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html
 * These are validation bounds, never an approved product catalog/default.
 */
function supportedManagedSize(cpu: number, memory: number): boolean {
  if (cpu === 256) return [512, 1024, 2048].includes(memory);
  const tiers: Record<number, [number, number, number]> = {
    512: [1024, 4096, 1024],
    1024: [2048, 8192, 1024],
    2048: [4096, 16384, 1024],
    4096: [8192, 30720, 1024],
    8192: [16384, 61440, 4096],
    16384: [32768, 122880, 8192],
  };
  const tier = tiers[cpu];
  return Boolean(tier && memory >= tier[0] && memory <= tier[1] && (memory - tier[0]) % tier[2] === 0);
}

/** Exact rational estimate; aggregate before invoice rounding. Never charges BYOC. */
export function managedUsageAmount(destination: FargateDestination, milliseconds: number, rate?: ManagedRate) {
  if (destination === "byoc") return { numerator: "0", denominator: "60000" };
  if (destination !== "managed") throw new Error("Invalid destination");
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) throw new Error("Invalid duration");
  const valid = validateManagedRates(rate ? [rate] : undefined)[0];
  return { numerator: (BigInt(milliseconds) * BigInt(valid.microMinorPerMinute)).toString(), denominator: "60000" };
}
