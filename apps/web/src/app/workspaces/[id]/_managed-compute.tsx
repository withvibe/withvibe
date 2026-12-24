"use client";

import { useEffect, useState } from "react";
import { formatBillingMoney } from "@/lib/billing-display";

export type ManagedOptions = {
  enabled: boolean; ready: boolean; reasons: string[]; internalTest: boolean; storagePolicy: string | null; localAllowed?: boolean;
  sizes: Array<{ sizeId: string; cpu: number; memoryMiB: number; currency: string; microMinorPerMinute: string; version: string }>;
};
type Usage = {
  asOf: string; periodStart: string | null; periodEnd: string | null; managedEnabled: boolean;
  environments: Array<{ envId: string; destination: "managed" | "byoc"; withvibeComputeCharge: string | null; stopConfirmed?: boolean; state: "running" | "stopping" | "stopped" | "unknown"; milliseconds: number | null; estimate: { currency: string; microMinor: string } | null; provisional: boolean; unresolved: boolean; storagePolicy: string | null }>;
};

export function useManagedOptions(workspaceId: string) {
  const [options, setOptions] = useState<ManagedOptions | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(`/api/workspaces/${workspaceId}/compute/managed`, { signal: controller.signal, cache: "no-store" }).then(async response => {
      if (controller.signal.aborted) return;
      if (response.status === 404) { setOptions(null); return; }
      if (!response.ok) throw new Error();
      const next = await response.json();
      if (!controller.signal.aborted) { setOptions(next); setFailed(false); }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [workspaceId]);
  return { options, failed };
}

export function ManagedComputeOverview({ workspaceId }: { workspaceId: string }) {
  const { options, failed } = useManagedOptions(workspaceId);
  return <section className="rounded-lg border border-border/60 bg-card/30 p-5 space-y-2" aria-labelledby="managed-title">
    <h2 id="managed-title" className="font-mono text-sm font-semibold">Managed compute: {options?.ready ? "ready for this workspace" : "not available for new starts"}</h2>
    {options?.internalTest && <p className="text-sm text-amber-500">Operator-scoped internal test. No real customer billing is enabled.</p>}
    <p className="text-sm text-muted-foreground">Managed admission is checked independently from Stripe test payment setup. BYOC compute is paid directly to your AWS account; the platform subscription is separate.</p>
    {options?.reasons.length ? <p className="text-sm text-amber-500">{options.reasons.map(reason => reason.replaceAll("_", " ")).join(" · ")}</p> : null}
    {failed && <p role="status" className="text-sm text-amber-500">Compute readiness is unavailable. New managed starts remain blocked.</p>}
    <p className="text-xs text-muted-foreground">Storage: {options?.storagePolicy ?? "Policy not configured; persistence and storage allowance are not confirmed."}</p>
    <EnvironmentComputeUsage workspaceId={workspaceId} />
  </section>;
}

export function EnvironmentComputeUsage({ workspaceId, envId }: { workspaceId: string; envId?: string }) {
  const [usage, setUsage] = useState<Usage | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const query = envId ? `?${new URLSearchParams({ envId })}` : "";
        const response = await fetch(`/api/workspaces/${workspaceId}/compute/managed/usage${query}`, { signal: controller.signal, cache: "no-store" });
        if (response.status === 404) return;
        if (!response.ok) throw new Error();
        const next = await response.json();
        if (!controller.signal.aborted) { setUsage(next); setFailed(false); }
      } catch { if (!controller.signal.aborted) setFailed(true); }
    };
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [workspaceId, envId]);
  if (failed) return <p className="text-xs text-amber-500">Cloud usage unavailable — cost unknown.</p>;
  if (!usage) return null;
  if (usage.environments.length === 0) return envId ? <p className="text-xs text-muted-foreground">Cloud runtime not observed; cost unknown.</p> : <p className="text-xs text-muted-foreground">No cloud runtime observations for this workspace. This does not establish a billable total.</p>;
  return <div className="space-y-2 text-xs text-muted-foreground"><p>{usage.periodStart && usage.periodEnd ? `Approved period: ${new Date(usage.periodStart).toISOString()} to ${new Date(usage.periodEnd).toISOString()} (exclusive).` : "Approved usage period unavailable; managed cost remains unknown."}</p>{usage.environments.map(item => <div key={item.envId} className="space-y-1">
    {!envId && <p className="font-mono break-all">{item.envId}</p>}
    <p>{item.state === "stopped" ? item.stopConfirmed ? "Provider-confirmed stopped" : "Stopped / provider confirmation unavailable" : item.state === "stopping" ? "Stopping — awaiting provider confirmation" : item.state === "running" ? "Provider observed running" : "Provider state unknown"} · {item.unresolved || item.milliseconds == null || !Number.isFinite(item.milliseconds) ? "Runtime unresolved" : `${(item.milliseconds / 60_000).toLocaleString(undefined, { maximumFractionDigits: 2 })} min this period`}</p>
    <p>WithVibe compute: {item.destination === "byoc" && item.withvibeComputeCharge === "0" ? "0 — AWS billed directly" : item.unresolved || !item.estimate ? "Estimate unknown" : formatBillingMoney(item.estimate.microMinor, item.estimate.currency)}{item.provisional ? " · provisional" : ""}</p>
  </div>)}<p>Estimates can change with late provider events; stopping is confirmed only by AWS. Storage is separate. As of {new Date(usage.asOf).toLocaleString()}.</p></div>;
}
