"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, ChevronLeft, Loader2, Play, Shield, Workflow, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { SecurityPanel } from "./_security-panel";

type WorkflowDef = {
  id: string;
  name: string;
  description: string | null;
  steps: { id: string; position: number; name: string; agent: { name: string } | null }[];
};

type RunRow = {
  id: string;
  workflowName: string;
  status: string;
  currentStep: number;
  steps: { position: number; status: string }[];
  report: string | null;
  createdAt: string;
  finishedAt: string | null;
};

const POLL_MS = 3000;

/**
 * Everything you can run against this env, in one place: the built-in
 * security scan and the workspace's own workflows.
 *
 * The security scan keeps its own panel rather than being reimplemented as a
 * workflow — it has a bespoke progress protocol and a structured result card
 * that a generic step runner has no way to produce. It is listed here because
 * this is where someone looks for "run a check", not because the two share an
 * implementation.
 */
export function WorkflowsPanel({
  workspaceId,
  envId,
  scanRequest,
  onScanHandled,
}: {
  workspaceId: string;
  envId: string;
  scanRequest: number | null;
  onScanHandled: () => void;
}) {
  const [workflows, setWorkflows] = useState<WorkflowDef[] | null>(null);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [starting, setStarting] = useState<string | null>(null);
  // The security scan is pushed in from elsewhere (the Git panel's button),
  // so an incoming request has to win over whatever is on screen.
  const [view, setView] = useState<
    { kind: "list" } | { kind: "security" } | { kind: "run"; runId: string }
  >({ kind: "list" });

  const loadWorkflows = useCallback(async () => {
    const res = await fetch(`/api/workspaces/${workspaceId}/workflows`);
    if (res.ok) setWorkflows((await res.json()) as WorkflowDef[]);
    else setWorkflows([]);
  }, [workspaceId]);

  const loadRuns = useCallback(async () => {
    const res = await fetch(`/api/workspaces/${workspaceId}/workflow-runs/${envId}`);
    if (res.ok) setRuns((await res.json()) as RunRow[]);
  }, [workspaceId, envId]);

  useEffect(() => {
    void loadWorkflows();
    void loadRuns();
  }, [loadWorkflows, loadRuns]);

  // Poll only while something is in flight. A finished run never changes.
  const anyRunning = runs.some((r) => r.status === "running");
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    if (!anyRunning) {
      if (pollRef.current) clearInterval(pollRef.current);
      pollRef.current = null;
      return;
    }
    pollRef.current = setInterval(() => void loadRuns(), POLL_MS);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
      pollRef.current = null;
    };
  }, [anyRunning, loadRuns]);

  useEffect(() => {
    if (scanRequest === null) return;
    setView({ kind: "security" });
  }, [scanRequest]);

  async function run(w: WorkflowDef) {
    setStarting(w.id);
    const res = await fetch(`/api/workspaces/${workspaceId}/workflows/${w.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ envId }),
    });
    setStarting(null);
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      runId?: string;
      error?: string;
      message?: string;
    };
    if (!res.ok || body.ok === false) {
      return toast.error(body.error || body.message || "Couldn't start the workflow.");
    }
    toast.success(`${w.name} started`);
    await loadRuns();
    if (body.runId) setView({ kind: "run", runId: body.runId });
  }

  if (view.kind === "security") {
    return (
      <div className="flex h-full flex-col">
        <PanelBack onBack={() => setView({ kind: "list" })} title="Security scan" />
        <div className="min-h-0 flex-1">
          <SecurityPanel
            workspaceId={workspaceId}
            envId={envId}
            scanRequest={scanRequest}
            onScanHandled={onScanHandled}
          />
        </div>
      </div>
    );
  }

  if (view.kind === "run") {
    const run = runs.find((r) => r.id === view.runId);
    const def = workflows?.find((w) => w.name === run?.workflowName);
    return (
      <div className="flex h-full flex-col">
        <PanelBack onBack={() => setView({ kind: "list" })} title={run?.workflowName ?? "Run"} />
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          {run ? <RunView run={run} def={def} /> : <Skeleton className="h-24 w-full" />}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto p-3 space-y-4">
      <section className="space-y-2">
        <h3 className="text-[10px] font-mono uppercase tracking-wider text-muted-foreground">
          Run a check
        </h3>

        <button
          type="button"
          onClick={() => setView({ kind: "security" })}
          className="w-full rounded-md border border-border/60 bg-muted/20 p-3 text-left transition-smooth hover:bg-muted/40"
        >
          <div className="flex items-center gap-2">
            <Shield className="size-4 shrink-0 text-primary" />
            <span className="flex-1 font-mono text-sm font-semibold">Security scan</span>
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              built-in
            </span>
          </div>
          <p className="mt-1 pl-6 text-xs text-muted-foreground">
            Scans everything changed against the base branch for secrets,
            injection, and dependency risk.
          </p>
        </button>

        {workflows === null ? (
          <Skeleton className="h-16 w-full" />
        ) : (
          workflows.map((w) => (
            <div
              key={w.id}
              className="rounded-md border border-border/60 bg-muted/20 p-3 space-y-1"
            >
              <div className="flex items-center gap-2">
                <Workflow className="size-4 shrink-0 text-primary" />
                <span className="flex-1 min-w-0 truncate font-mono text-sm font-semibold">
                  {w.name}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 text-xs"
                  disabled={starting === w.id}
                  onClick={() => void run(w)}
                >
                  {starting === w.id ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <Play className="size-3" />
                  )}
                  Run
                </Button>
              </div>
              <p className="pl-6 text-[11px] font-mono text-muted-foreground">
                {w.steps.map((s) => s.name).join("  →  ")}
              </p>
            </div>
          ))
        )}

        {workflows?.length === 0 && (
          <p className="text-xs text-muted-foreground">
            No workflows yet.{" "}
            <Link
              href={`/workspaces/${workspaceId}/settings/workflows`}
              className="text-primary underline underline-offset-2"
            >
              Create one
            </Link>{" "}
            — a sequence of agents with one report at the end.
          </p>
        )}
      </section>

      {runs.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-[10px] font-mono uppercase tracking-wider text-muted-foreground">
            Recent runs
          </h3>
          <ul className="space-y-1.5">
            {runs.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => setView({ kind: "run", runId: r.id })}
                  className="flex w-full items-center gap-2 rounded-md border border-border/50 px-2.5 py-2 text-left transition-smooth hover:bg-muted/40"
                >
                  <StatusDot status={r.status} />
                  <span className="flex-1 min-w-0 truncate font-mono text-xs">
                    {r.workflowName}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                    {r.status === "running"
                      ? `step ${r.currentStep + 1}/${r.steps.length}`
                      : new Date(r.createdAt).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function PanelBack({ onBack, title }: { onBack: () => void; title: string }) {
  return (
    <div className="flex shrink-0 items-center gap-1 border-b border-border/60 px-2 py-1.5">
      <Button variant="ghost" size="icon" className="size-6" onClick={onBack} aria-label="Back">
        <ChevronLeft className="size-4" />
      </Button>
      <span className="font-mono text-xs font-semibold">{title}</span>
    </div>
  );
}

function StatusDot({ status }: { status: string }) {
  if (status === "running") return <Loader2 className="size-3 shrink-0 animate-spin text-primary" />;
  if (status === "done") return <Check className="size-3 shrink-0 text-emerald-400" />;
  return <X className="size-3 shrink-0 text-destructive" />;
}

/**
 * The run itself: where it is now, and the report once there is one.
 *
 * Steps are a vertical rail rather than a row of chips — a workflow is read
 * as an order, and vertical is where the eye already expects a sequence.
 */
function RunView({ run, def }: { run: RunRow; def: WorkflowDef | undefined }) {
  return (
    <div className="space-y-4">
      <ol className="relative space-y-0">
        {run.steps.map((s, i) => {
          const name = def?.steps.find((d) => d.position === s.position)?.name ?? `Step ${i + 1}`;
          const agent = def?.steps.find((d) => d.position === s.position)?.agent?.name;
          const last = i === run.steps.length - 1;
          return (
            <li key={s.position} className="flex gap-3">
              <div className="flex flex-col items-center">
                <span
                  className={cn(
                    "flex size-6 shrink-0 items-center justify-center rounded-full border font-mono text-[10px]",
                    s.status === "done" && "border-emerald-500/40 bg-emerald-500/15 text-emerald-300",
                    s.status === "running" && "border-primary/50 bg-primary/15 text-primary",
                    s.status === "pending" && "border-border/60 text-muted-foreground",
                    (s.status === "error" || s.status === "interrupted") &&
                      "border-destructive/50 bg-destructive/15 text-destructive"
                  )}
                >
                  {s.status === "done" ? (
                    <Check className="size-3" />
                  ) : s.status === "running" ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : s.status === "pending" ? (
                    i + 1
                  ) : (
                    <X className="size-3" />
                  )}
                </span>
                {/* The connector is what turns a list into a sequence. */}
                {!last && (
                  <span
                    className={cn(
                      "w-px flex-1 min-h-6",
                      s.status === "done" ? "bg-emerald-500/30" : "bg-border/60"
                    )}
                  />
                )}
              </div>
              <div className={cn("min-w-0 flex-1", last ? "pb-0" : "pb-4")}>
                <p
                  className={cn(
                    "font-mono text-xs",
                    s.status === "pending" ? "text-muted-foreground" : "text-foreground"
                  )}
                >
                  {name}
                </p>
                {agent && (
                  <p className="font-mono text-[10px] text-muted-foreground">{agent}</p>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      {run.status === "running" && (
        <p className="text-xs text-muted-foreground">
          Running. You can close this and keep working — the report lands in
          the chat when the last step finishes.
        </p>
      )}

      {run.report && (
        <div className="rounded-md border border-border/60 bg-muted/20 p-3">
          <div className="prose prose-sm prose-invert max-w-none text-xs [&_h1]:text-sm [&_h2]:text-xs [&>*:first-child]:mt-0">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{run.report}</ReactMarkdown>
          </div>
        </div>
      )}
    </div>
  );
}
