import { BadRequestException } from "@nestjs/common";
import { assertComposeStringSafe, ComposeSecurityError } from "../docker/compose-security";

/**
 * Fail-fast compose check at save time so an obviously-dangerous paste is
 * rejected with a 400 immediately. NOT the security boundary — the
 * authoritative gate runs at start/rebuild in DockerService (it resolves
 * ${VAR}/extends/include and the realpath containment). This is purely UX.
 */
export function assertComposeOrBadRequest(yaml: string): void {
  try {
    // Best-effort save-time fail-fast on the RAW (pre-rewrite) compose,
    // which normally names no proxy network at all — the rewriter injects
    // the per-env external net later. We still allow the legacy shared
    // PROXY_NETWORK so a hand-authored compose referencing it isn't
    // rejected here; the authoritative runtime gate (DockerService) also
    // allows this env's per-env `<project>-edge` net.
    assertComposeStringSafe(yaml, {
      allowedExternalNetworks: [process.env.PROXY_NETWORK || "proxy"],
    });
  } catch (err) {
    if (err instanceof ComposeSecurityError) throw new BadRequestException(err.message);
    throw err;
  }
}
