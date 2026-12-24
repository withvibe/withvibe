import { Injectable, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { EdgeNetworkingService } from "./edge-networking.service";

/** How often to check that Traefik is still bridged to every running env. */
const SWEEP_INTERVAL_MS = 30_000;

/** Give the stack a moment to settle before the first sweep on boot. */
const FIRST_SWEEP_DELAY_MS = 10_000;

/**
 * Keeps public routing alive across a Traefik restart.
 *
 * Traefik is bridged onto an env's edge network when that env starts. If
 * Traefik is later restarted — an upgrade, a config change, a crash — it
 * returns attached to no env network at all, and every running env's preview
 * URL stops answering. The env's own containers remain up and healthy, so
 * there is no failing healthcheck, no error in any log, and no signal in the
 * UI. The first anyone learns of it is a dead link.
 *
 * A boot hook cannot cover this: Traefik restarts independently of the API, so
 * by the time the API would next start, the envs have been unreachable for
 * however long. This sweeps on a timer instead, so the window is bounded by
 * SWEEP_INTERVAL_MS no matter what caused the restart.
 *
 * The sweep is cheap and idempotent — when everything is already attached it
 * performs one `docker network inspect` per running env and changes nothing.
 */
@Injectable()
export class EdgeReconcilerService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(
    @InjectPinoLogger(EdgeReconcilerService.name)
    private readonly logger: PinoLogger,
    private readonly edgeNetworking: EdgeNetworkingService
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setTimeout(() => {
      void this.sweep();
      // setInterval only after the first run, so a slow first sweep cannot
      // overlap with the schedule being established.
      this.timer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
    }, FIRST_SWEEP_DELAY_MS);

    // Do not hold the process open for this.
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    clearInterval(this.timer);
    this.timer = null;
  }

  private async sweep(): Promise<void> {
    // A sweep that runs long (many envs, slow docker) must not stack up behind
    // itself — skipping a tick is harmless, the next one covers it.
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      await this.edgeNetworking.reconcileTraefikAttachments();
    } catch (err) {
      // Never let a reconciler failure take down the API. The next tick retries.
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Traefik edge reconciliation sweep failed; will retry on the next tick"
      );
    } finally {
      this.sweeping = false;
    }
  }
}
