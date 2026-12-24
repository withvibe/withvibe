"use client";

import { useState } from "react";
import { Bot, GripVertical, Plus, Sparkles, Trash2, FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

export type AgentOption = { id: string; slug: string; name: string };
export type Step = { name: string; agentId: string | null; instructions: string };

/**
 * The flow canvas.
 *
 * Vertical rather than horizontal: the engine runs a straight line, vertical
 * scales past four steps without sideways scrolling, and it is the shape
 * people already recognize from every automation builder they have used.
 *
 * Drawn with CSS and inline SVG rather than a canvas library — the whole
 * graph is a single column, so a layout engine would be carrying a diagram
 * it never gets to draw. If branching ever lands, this is the piece to
 * replace, and the step data does not change when it does.
 */
export function WorkflowCanvas({
  steps,
  agents,
  onChange,
}: {
  steps: Step[];
  agents: AgentOption[];
  onChange: (steps: Step[]) => void;
}) {
  const [selected, setSelected] = useState<number | null>(0);
  const [dragging, setDragging] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);

  function patch(index: number, p: Partial<Step>) {
    onChange(steps.map((s, i) => (i === index ? { ...s, ...p } : s)));
  }

  function insertAt(index: number) {
    const next = [...steps];
    next.splice(index, 0, { name: "", agentId: null, instructions: "" });
    onChange(next);
    setSelected(index);
  }

  function removeAt(index: number) {
    onChange(steps.filter((_, i) => i !== index));
    setSelected((cur) => (cur === null ? null : Math.max(0, Math.min(cur, steps.length - 2))));
  }

  function drop(target: number) {
    if (dragging === null || dragging === target) return;
    const next = [...steps];
    const [moved] = next.splice(dragging, 1);
    next.splice(dragging < target ? target - 1 : target, 0, moved);
    onChange(next);
    setDragging(null);
    setDragOver(null);
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
      {/* ---- canvas ------------------------------------------------- */}
      <div
        className="rounded-lg border border-border/60 p-4 overflow-y-auto max-h-[32rem]"
        style={{
          // A dotted grid reads as "a surface you build on" at basically no
          // cost — no image, no library, and it stays crisp at any zoom.
          backgroundImage:
            "radial-gradient(circle, color-mix(in oklab, currentColor 12%, transparent) 1px, transparent 1px)",
          backgroundSize: "16px 16px",
        }}
      >
        <Terminator label="Start" icon={<Sparkles className="size-3" />} />
        <Connector onAdd={() => insertAt(0)} active={dragOver === 0} onDropHere={() => drop(0)} onDragOver={() => setDragOver(0)} />

        {steps.map((step, i) => {
          const agent = agents.find((a) => a.id === step.agentId);
          return (
            <div key={i}>
              <div
                draggable
                onDragStart={() => setDragging(i)}
                onDragEnd={() => {
                  setDragging(null);
                  setDragOver(null);
                }}
                onClick={() => setSelected(i)}
                className={cn(
                  "group relative flex cursor-pointer items-start gap-2 rounded-lg border bg-card px-3 py-2.5 transition-smooth",
                  selected === i
                    ? "border-primary/60 ring-1 ring-primary/30"
                    : "border-border/70 hover:border-border",
                  dragging === i && "opacity-40"
                )}
              >
                <GripVertical className="mt-0.5 size-3.5 shrink-0 cursor-grab text-muted-foreground/50 group-hover:text-muted-foreground" />
                <span className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/10 font-mono text-[10px] text-primary">
                  {i + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <p
                    className={cn(
                      "truncate font-mono text-xs",
                      step.name ? "text-foreground" : "text-muted-foreground italic"
                    )}
                  >
                    {step.name || "Untitled step"}
                  </p>
                  <p className="mt-0.5 flex items-center gap-1 text-[10px] font-mono text-muted-foreground">
                    <Bot className="size-2.5" />
                    {agent?.name ?? "Main agent"}
                  </p>
                  {!step.instructions.trim() && (
                    <p className="mt-0.5 text-[10px] text-amber-400/80">Needs instructions</p>
                  )}
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 text-destructive hover:text-destructive"
                  disabled={steps.length === 1}
                  onClick={(e) => {
                    e.stopPropagation();
                    removeAt(i);
                  }}
                  aria-label={`Remove step ${i + 1}`}
                >
                  <Trash2 className="size-3" />
                </Button>
              </div>
              <Connector
                onAdd={() => insertAt(i + 1)}
                active={dragOver === i + 1}
                onDropHere={() => drop(i + 1)}
                onDragOver={() => setDragOver(i + 1)}
              />
            </div>
          );
        })}

        <Terminator label="Report" icon={<FileText className="size-3" />} />
      </div>

      {/* ---- inspector ----------------------------------------------- */}
      <div className="rounded-lg border border-border/60 p-4">
        {selected === null || !steps[selected] ? (
          <p className="text-sm text-muted-foreground">
            Pick a step on the left to edit it, or use a{" "}
            <span className="font-mono">+</span> to add one.
          </p>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <span className="flex size-5 items-center justify-center rounded-full bg-primary/10 font-mono text-[10px] text-primary">
                {selected + 1}
              </span>
              <Input
                value={steps[selected].name}
                onChange={(e) => patch(selected, { name: e.target.value })}
                placeholder={`Step ${selected + 1} — e.g. "Security scan"`}
                className="h-8 flex-1 font-mono text-xs"
              />
              <select
                value={steps[selected].agentId ?? ""}
                onChange={(e) => patch(selected, { agentId: e.target.value || null })}
                className="h-8 rounded-md border border-input bg-background px-2 font-mono text-[11px]"
                title="Which specialist runs this step"
              >
                <option value="">Main agent</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>
            <Textarea
              value={steps[selected].instructions}
              onChange={(e) => patch(selected, { instructions: e.target.value })}
              rows={10}
              placeholder={
                "What this step should do. It sees the earlier steps' reports and nothing else.\n\n" +
                'e.g. "Run the integration tests for the issuance flow. If none exist for it, write them first, then run them."'
              }
              className="resize-none text-[13px]"
            />
            <p className="text-[11px] text-muted-foreground">
              Drag a step to reorder. The run stops if a step fails, so later
              steps never report on work that did not happen.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

/** A start/end cap, so the column reads as a flow and not a list. */
function Terminator({ label, icon }: { label: string; icon: React.ReactNode }) {
  return (
    <div className="flex justify-center">
      <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
        {icon}
        {label}
      </span>
    </div>
  );
}

/**
 * The line between two steps, doubling as the drop target and the place to
 * insert. Putting "add" on the connector rather than in a toolbar is what
 * makes position obvious: you add it *here*, not "at the end and then move
 * it".
 */
function Connector({
  onAdd,
  active,
  onDropHere,
  onDragOver,
}: {
  onAdd: () => void;
  active: boolean;
  onDropHere: () => void;
  onDragOver: () => void;
}) {
  return (
    <div
      className="group/conn relative flex h-7 items-center justify-center"
      onDragOver={(e) => {
        e.preventDefault();
        onDragOver();
      }}
      onDrop={(e) => {
        e.preventDefault();
        onDropHere();
      }}
    >
      <span
        className={cn(
          "absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors",
          active ? "bg-primary" : "bg-border"
        )}
      />
      <button
        type="button"
        onClick={onAdd}
        aria-label="Add a step here"
        className={cn(
          "relative z-10 flex size-5 items-center justify-center rounded-full border bg-background transition-all",
          "opacity-0 group-hover/conn:opacity-100 focus-visible:opacity-100",
          "border-border text-muted-foreground hover:border-primary hover:text-primary"
        )}
      >
        <Plus className="size-3" />
      </button>
    </div>
  );
}
