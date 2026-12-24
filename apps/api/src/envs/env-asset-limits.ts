import { BadRequestException } from "@nestjs/common";

export type EnvAssetMeta = { path: string; size: number; updatedAt: string };

export const ENV_ASSETS_SUBDIR = "assets";
export const MAX_ENV_ASSET_FILES = 500;
export const MAX_ENV_ASSET_PATH_LENGTH = 400;
export const MAX_ENV_ASSET_FILE_BYTES = 10 * 1024 * 1024; // 10 MB / file
export const MAX_ENV_ASSETS_TOTAL_BYTES = 100 * 1024 * 1024; // 100 MB / env

/**
 * Normalize a user-supplied relative path for storing under `assets/`.
 * Returns the canonical path or throws BadRequestException.
 */
export function normalizeAssetPath(p: string): string {
  const normalized = p.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized.length === 0 || normalized.length > MAX_ENV_ASSET_PATH_LENGTH) {
    throw new BadRequestException(`Invalid asset path: "${p}"`);
  }
  const segs = normalized.split("/");
  if (segs.some((seg) => seg === "" || seg === "." || seg === "..") || normalized.startsWith(".withvibe-")) {
    throw new BadRequestException(`Invalid asset path: "${p}"`);
  }
  return normalized;
}
