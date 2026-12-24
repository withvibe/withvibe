"use client";

import { use, useEffect, useState } from "react";
import { WorkflowsEditor } from "./_editor";

/**
 * Workflows get their own page under Agents rather than a section in
 * Settings. A workflow is a thing you run, like an agent — Settings is for
 * what the workspace *is*, not for what it can do.
 */
export default function WorkspaceWorkflowsPage(
  props: PageProps<"/workspaces/[id]/settings/workflows">
) {
  const { id } = use(props.params);
  const [isAdmin, setIsAdmin] = useState(false);

  // The workspace payload carries the caller's role; `/members/me` is
  // PATCH-only, so asking it was a silent 405 and every admin saw the
  // read-only view.
  useEffect(() => {
    void (async () => {
      const res = await fetch(`/api/workspaces/${id}`);
      if (!res.ok) return;
      const ws = (await res.json()) as { role?: string };
      setIsAdmin(ws.role === "admin");
    })();
  }, [id]);

  return (
    <div className="max-w-5xl mx-auto p-6 sm:p-8 space-y-6">
      <div>
        <h1 className="text-xl font-mono font-bold tracking-tight">Workflows</h1>
        <p className="text-sm text-muted-foreground mt-1">
          A sequence of agents run one after another — a security scan, then a
          standards check, then the integration tests — with one report at the
          end. Each step sees what the earlier steps found. Run one from any
          environment&apos;s Workflows panel, or just ask for it in the chat.
        </p>
      </div>
      <WorkflowsEditor id={id} isAdmin={isAdmin} />
    </div>
  );
}
