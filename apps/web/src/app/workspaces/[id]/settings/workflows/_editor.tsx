"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus, Trash2, Workflow as WorkflowIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "sonner";
import { WorkflowCanvas, type Step } from "./_canvas";

type AgentOption = { id: string; slug: string; name: string };

type Workflow = {
  id: string;
  name: string;
  description: string | null;
  steps: {
    id: string;
    position: number;
    name: string;
    agent: AgentOption | null;
    instructions: string;
  }[];
};

const blankStep = (): Step => ({ name: "", agentId: null, instructions: "" });

/**
 * Workflow definitions: a name and an ordered list of steps, each a specialist
 * plus what to tell it. Running one is done from the chat ("run the pre-PR
 * review") — this screen is only where they are written.
 */
export function WorkflowsEditor({ id, isAdmin }: { id: string; isAdmin: boolean }) {
  const [workflows, setWorkflows] = useState<Workflow[] | null>(null);
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [editing, setEditing] = useState<{
    id?: string;
    name: string;
    description: string;
    steps: Step[];
  } | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const [wfRes, agentRes] = await Promise.all([
      fetch(`/api/workspaces/${id}/workflows`),
      fetch(`/api/workspaces/${id}/agents`),
    ]);
    if (wfRes.ok) setWorkflows((await wfRes.json()) as Workflow[]);
    if (agentRes.ok) {
      const list = (await agentRes.json()) as AgentOption[];
      setAgents(Array.isArray(list) ? list : []);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  function startNew() {
    setEditing({ name: "", description: "", steps: [blankStep()] });
  }

  function startEdit(w: Workflow) {
    setEditing({
      id: w.id,
      name: w.name,
      description: w.description ?? "",
      steps: w.steps.map((s) => ({
        name: s.name,
        agentId: s.agent?.id ?? null,
        instructions: s.instructions,
      })),
    });
  }

  function patchStep(index: number, patch: Partial<Step>) {
    setEditing((prev) =>
      prev
        ? { ...prev, steps: prev.steps.map((s, i) => (i === index ? { ...s, ...patch } : s)) }
        : prev
    );
  }

  function moveStep(index: number, delta: number) {
    setEditing((prev) => {
      if (!prev) return prev;
      const target = index + delta;
      if (target < 0 || target >= prev.steps.length) return prev;
      const steps = [...prev.steps];
      [steps[index], steps[target]] = [steps[target], steps[index]];
      return { ...prev, steps };
    });
  }

  async function save() {
    if (!editing) return;
    const steps = editing.steps.filter((s) => s.instructions.trim());
    if (!editing.name.trim()) return toast.error("Give the workflow a name.");
    if (steps.length === 0) return toast.error("Every step needs instructions.");

    setSaving(true);
    const res = await fetch(`/api/workspaces/${id}/workflows`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: editing.id,
        name: editing.name.trim(),
        description: editing.description.trim() || null,
        steps: steps.map((s, i) => ({
          name: s.name.trim() || `Step ${i + 1}`,
          agentId: s.agentId,
          instructions: s.instructions.trim(),
        })),
      }),
    });
    setSaving(false);
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { message?: string };
      return toast.error(j.message || "Couldn't save the workflow.");
    }
    toast.success(editing.id ? "Workflow updated" : "Workflow created");
    setEditing(null);
    void load();
  }

  async function remove(w: Workflow) {
    if (!confirm(`Delete "${w.name}"? Past runs keep their reports.`)) return;
    const res = await fetch(`/api/workspaces/${id}/workflows/${w.id}`, { method: "DELETE" });
    if (!res.ok) return toast.error("Couldn't delete it.");
    toast.success("Workflow deleted");
    void load();
  }

  if (workflows === null) return <Skeleton className="h-24 w-full" />;

  if (editing) {
    return (
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label className="text-xs font-mono">Name</Label>
            <Input
              value={editing.name}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
              placeholder="Pre-PR review"
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs font-mono">
              What it&apos;s for <span className="opacity-60">(optional)</span>
            </Label>
            <Input
              value={editing.description}
              onChange={(e) => setEditing({ ...editing, description: e.target.value })}
              placeholder="Run before opening a pull request"
            />
          </div>
        </div>

        <WorkflowCanvas
          steps={editing.steps}
          agents={agents}
          onChange={(steps) => setEditing({ ...editing, steps })}
        />

        <div className="flex gap-2">
          <Button onClick={save} disabled={saving} size="sm">
            {saving ? "Saving…" : editing.id ? "Save changes" : "Create workflow"}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setEditing(null)}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {workflows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No workflows yet. A workflow is a sequence of agents run one after
          another — a security scan, then a standards check, then the
          integration tests — with one report at the end.
        </p>
      ) : (
        <ul className="space-y-2">
          {workflows.map((w) => (
            <li
              key={w.id}
              className="rounded-md border border-border/60 bg-muted/20 p-3 flex items-start gap-3"
            >
              <WorkflowIcon className="size-4 shrink-0 mt-0.5 text-primary" />
              <div className="min-w-0 flex-1">
                <p className="font-mono text-sm font-semibold">{w.name}</p>
                {w.description && (
                  <p className="text-xs text-muted-foreground mt-0.5">{w.description}</p>
                )}
                <p className="mt-1.5 text-[11px] font-mono text-muted-foreground">
                  {w.steps
                    .map((s) => (s.agent ? `${s.name} (${s.agent.name})` : s.name))
                    .join("  →  ")}
                </p>
              </div>
              {isAdmin && (
                <div className="flex shrink-0 gap-1">
                  <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => startEdit(w)}>
                    Edit
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7 text-destructive hover:text-destructive"
                    onClick={() => remove(w)}
                    aria-label={`Delete ${w.name}`}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {isAdmin ? (
        <Button variant="outline" size="sm" className="gap-1" onClick={startNew}>
          <Plus className="size-3.5" /> New workflow
        </Button>
      ) : (
        <p className="text-xs text-muted-foreground">Admins can add workflows.</p>
      )}

      <p className="text-xs text-muted-foreground">
        To run one, ask in any env&apos;s chat — &quot;run the pre-PR
        review&quot;. The steps run one at a time while you keep working, and
        the combined report comes back when the last one finishes.
      </p>
    </div>
  );
}
