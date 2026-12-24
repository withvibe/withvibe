"use client";

import { useRouter } from "next/navigation";
import { use, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { RoutingModeFields, type RoutingMode } from "@/components/routing-mode-fields";
import { BranchCombobox } from "@/components/branch-combobox";
import { useManagedOptions } from "../../_managed-compute";
import { formatBillingMoney } from "@/lib/billing-display";
import { Check, Loader2, X } from "lucide-react";
import { IdeShell } from "@/components/ide-shell";
import {
  SidebarNav,
  type SectionEntry,
  type SectionKey,
  type SectionStatus,
} from "./_components/sidebar-nav";
import { AiPanelStub } from "./_components/ai-panel-stub";
import { useDemoMode } from "../../_demo-mode";

type Repo = {
  id: string;
  name: string;
  defaultForNewEnvs: boolean;
  cloneStatus: "pending" | "cloning" | "ready" | "error";
};

type BranchInfo = {
  branches: string[];
  defaultBranch: string | null;
  loading: boolean;
};

type TemplateVariableKind =
  | "system-port"
  | "user-input"
  | "secret"
  | "default";

type TemplateVariable = {
  key: string;
  kind: TemplateVariableKind;
  label?: string;
  description?: string;
  defaultValue?: string;
  required?: boolean;
  secretName?: string;
};

type TemplateRepoRef = {
  repoId: string;
  baseBranch: string | null;
  repo: { id: string; name: string };
};

type TemplateSummary = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  variables: TemplateVariable[];
  repos: TemplateRepoRef[];
  routingMode: RoutingMode;
  routingBaseDomain: string | null;
  qaBrowserMode: "sidecar" | "user_browser";
};

type ComputeTarget = "local" | "fargate";

const COMPUTE_TARGET_CHOICES: {
  id: ComputeTarget;
  label: string;
  hint: string;
  available: boolean;
}[] = [
  {
    id: "local",
    label: "This server",
    hint: "Runs on the host Docker daemon, next to the platform.",
    available: true,
  },
  {
    id: "fargate",
    label: "AWS Fargate",
    hint: "Isolated ECS task. Choose operator-managed or customer AWS below. Images-only compose and subdomain routing are required.",
    available: true,
  },
];

export default function NewEnvironmentPage(
  props: PageProps<"/workspaces/[id]/environments/new">
) {
  const { id } = use(props.params);
  const router = useRouter();
  const demoMode = useDemoMode();
  const [repos, setRepos] = useState<Repo[] | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [composeFile, setComposeFile] = useState("");
  const [stagedAssets, setStagedAssets] = useState<
    { path: string; file: File }[]
  >([]);
  const [selectedRepoIds, setSelectedRepoIds] = useState<Set<string>>(
    new Set()
  );
  const [branchInfo, setBranchInfo] = useState<Record<string, BranchInfo>>({});
  const [chosenBranch, setChosenBranch] = useState<Record<string, string | null>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [templates, setTemplates] = useState<TemplateSummary[] | null>(null);
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [templateVars, setTemplateVars] = useState<Record<string, string>>({});
  const [requestedRoutingMode, setRoutingMode] = useState<RoutingMode>("port");
  const [routingBaseDomain, setRoutingBaseDomain] = useState("");
  const [qaBrowserMode, setQaBrowserMode] = useState<
    "sidecar" | "user_browser"
  >("sidecar");
  // Where this env will run. Seeded from the workspace default below; the
  // user can override per env. Unlike routing/QA mode this is not a template
  // property — the same template can be materialized on either target.
  const [requestedComputeTarget, setComputeTarget] = useState<ComputeTarget>("local");
  const [fargateDestination, setFargateDestination] = useState<"byoc" | "managed">("byoc");
  const [managedSizeId, setManagedSizeId] = useState("");
  const { options: managedOptions, failed: managedOptionsFailed } = useManagedOptions(id);
  const computeTarget = managedOptions?.localAllowed === false ? "fargate" : requestedComputeTarget;
  const routingMode = computeTarget === "fargate" && !templateId ? "subdomain" : requestedRoutingMode;
  const managedSelectionValid = Boolean(managedOptions?.ready && managedOptions.sizes.some(size => size.sizeId === managedSizeId));
  const [activeSection, setActiveSection] = useState<SectionKey>("basics");
  // Simple mode is the default: template, name, description, done.
  //
  // Everything else on this page — repo selection, base branches, routing
  // mode, compute target, custom compose — is already decided by the template.
  // Showing those controls to someone who picked a template asks them to
  // re-confirm choices they didn't make and can't evaluate, and the sidebar
  // full of section checkmarks reads as "this is a long form" before they've
  // typed anything. One-way door: advanced reveals more, never less.
  const [advanced, setAdvanced] = useState(false);

  useEffect(() => {
    fetch(`/api/workspaces/${id}/repos`)
      .then((r) => r.json())
      .then((data: Repo[]) => {
        setRepos(data);
        const defaults = new Set(
          data.filter((r) => r.defaultForNewEnvs).map((r) => r.id)
        );
        setSelectedRepoIds(defaults);
      });
    fetch(`/api/workspaces/${id}/env-templates`)
      .then((r) => (r.ok ? r.json() : []))
      .then((data: TemplateSummary[]) => setTemplates(data))
      .catch(() => setTemplates([]));
    // Seed the compute target from the workspace default. Readable by any
    // member (getIntegrations checks membership, not admin). On failure we
    // keep "local" — the safe, always-available target.
    fetch(`/api/workspaces/${id}/settings/integrations`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { defaultComputeTarget?: ComputeTarget } | null) => {
        if (data?.defaultComputeTarget) setComputeTarget(data.defaultComputeTarget);
      })
      .catch(() => {});
  }, [id]);

  const selectedTemplate =
    templateId && templates
      ? templates.find((t) => t.id === templateId) || null
      : null;
  const templateOwnsRepos =
    !!selectedTemplate && (selectedTemplate.repos?.length ?? 0) > 0;

  // When a template is picked, pre-fill user-input defaults once and mirror
  // the template's routing config (which the env will inherit on submit).
  useEffect(() => {
    if (!selectedTemplate) {
      setTemplateVars({});
      return;
    }
    setTemplateVars((prev) => {
      const next = { ...prev };
      for (const v of selectedTemplate.variables) {
        if (v.kind !== "user-input") continue;
        if (next[v.key] === undefined) {
          next[v.key] = v.defaultValue ?? "";
        }
      }
      return next;
    });
    setRoutingMode(selectedTemplate.routingMode);
    setRoutingBaseDomain(selectedTemplate.routingBaseDomain ?? "");
    setQaBrowserMode(selectedTemplate.qaBrowserMode);
  }, [selectedTemplate]);

  const loadBranches = useCallback(
    async (repoId: string) => {
      if (branchInfo[repoId]) return;
      setBranchInfo((prev) => ({
        ...prev,
        [repoId]: { branches: [], defaultBranch: null, loading: true },
      }));
      const res = await fetch(
        `/api/workspaces/${id}/repos/${repoId}/branches`
      );
      if (!res.ok) {
        setBranchInfo((prev) => ({
          ...prev,
          [repoId]: { branches: [], defaultBranch: null, loading: false },
        }));
        return;
      }
      const data = (await res.json()) as {
        branches: string[];
        defaultBranch: string | null;
      };
      setBranchInfo((prev) => ({
        ...prev,
        [repoId]: {
          branches: data.branches,
          defaultBranch: data.defaultBranch,
          loading: false,
        },
      }));
      if (data.defaultBranch) {
        // Don't clobber a branch already chosen — e.g. a template's
        // configured base branch seeded before this fetch resolves. The
        // functional update keeps it race-safe against the seeding effect.
        setChosenBranch((prev) =>
          prev[repoId] ? prev : { ...prev, [repoId]: data.defaultBranch! }
        );
      }
    },
    [id, branchInfo]
  );

  // Preload branches for repos selected by default.
  useEffect(() => {
    for (const repoId of selectedRepoIds) loadBranches(repoId);
  }, [selectedRepoIds, loadBranches]);

  // When a template owns the repos, preload each repo's branch list and seed
  // its picker with the template's configured base branch. If the template
  // left it unset, loadBranches falls back to the repo's default branch.
  useEffect(() => {
    if (!templateOwnsRepos || !selectedTemplate) return;
    for (const r of selectedTemplate.repos) {
      const tb = r.baseBranch;
      if (tb) {
        setChosenBranch((prev) =>
          prev[r.repoId] === undefined ? { ...prev, [r.repoId]: tb } : prev
        );
      }
      void loadBranches(r.repoId);
    }
  }, [templateOwnsRepos, selectedTemplate, loadBranches]);

  function toggleRepo(repoId: string) {
    setSelectedRepoIds((prev) => {
      const next = new Set(prev);
      if (next.has(repoId)) next.delete(repoId);
      else {
        next.add(repoId);
        void loadBranches(repoId);
      }
      return next;
    });
  }

  // Section completion: drives the sidebar checkmarks. The form is still
  // submitted via the button in the header, but this gives the user a clear
  // map of what's done and what's left.
  const sections = useMemo<SectionEntry[]>(() => {
    const basicsStatus: SectionStatus = title.trim().length > 0
      ? "complete"
      : "incomplete";

    let codeStatus: SectionStatus;
    if (templateOwnsRepos) {
      const requiredVars = selectedTemplate!.variables.filter(
        (v) => v.kind === "user-input" && v.required
      );
      const missing = requiredVars.some(
        (v) => !(templateVars[v.key] ?? "").trim()
      );
      codeStatus = missing ? "incomplete" : "complete";
    } else {
      codeStatus = selectedRepoIds.size > 0 ? "complete" : "incomplete";
    }

    const runtimeOk =
      routingMode !== "subdomain" || routingBaseDomain.trim().length > 0;
    const runtimeStatus: SectionStatus = runtimeOk ? "complete" : "warning";

    return [
      {
        key: "basics",
        label: "Basics",
        status: basicsStatus,
        hint: basicsStatus === "complete" ? undefined : "Give the env a name",
      },
      {
        key: "code",
        label: "Code",
        status: codeStatus,
        hint:
          codeStatus === "complete"
            ? undefined
            : templateOwnsRepos
            ? "Fill required template inputs"
            : "Select at least one repo",
      },
      {
        key: "runtime",
        label: "Runtime",
        status: runtimeStatus,
        hint:
          runtimeStatus === "warning"
            ? "Subdomain routing needs a base domain"
            : undefined,
      },
      ...(templateId
        ? []
        : ([
            {
              key: "advanced",
              label: "Advanced",
              status: "optional",
              hint: "Custom docker-compose + extra files",
            },
          ] as SectionEntry[])),
    ];
  }, [
    title,
    selectedRepoIds,
    templateOwnsRepos,
    selectedTemplate,
    templateVars,
    routingMode,
    routingBaseDomain,
    templateId,
  ]);

  // If a template is selected, Advanced is hidden — collapse a stale
  // "advanced" selection to "basics" at render time without an effect.
  const effectiveSection: SectionKey =
    templateId && activeSection === "advanced" ? "basics" : activeSection;

  // Required template inputs still have to be collected in simple mode —
  // skipping them would just move the failure to the API.
  const requiredTemplateInputs = (selectedTemplate?.variables ?? []).filter(
    (v) => v.kind === "user-input" && v.required
  );
  // With exactly one template there is no chooser to pick it, so select it
  // here. Showing it as chosen while leaving `templateId` null is how the
  // Create button ended up permanently disabled.
  useEffect(() => {
    if (templateId) return;
    if (templates?.length === 1) setTemplateId(templates[0].id);
  }, [templates, templateId]);

  const simpleCanSubmit =
    title.trim().length > 0 &&
    !!templateId &&
    requiredTemplateInputs.every((v) => (templateVars[v.key] ?? "").trim().length > 0);

  const canSubmit =
    (computeTarget !== "fargate" || routingMode === "subdomain") &&
    (computeTarget !== "fargate" || fargateDestination !== "managed" || managedSelectionValid) &&
    title.trim().length > 0 &&
    (templateOwnsRepos || selectedRepoIds.size > 0) &&
    (routingMode !== "subdomain" || routingBaseDomain.trim().length > 0);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (computeTarget === "fargate" && routingMode !== "subdomain") {
      setError("AWS Fargate requires subdomain routing. Choose a template configured for subdomain routing.");
      return;
    }
    if (computeTarget === "fargate" && fargateDestination === "managed" && !managedSelectionValid) {
      setError("Managed compute is not ready or an approved size and rate have not been selected.");
      return;
    }
    // Demo mode: let visitors explore the whole create flow, but block the
    // actual save (the API also rejects it). Surfaces the capability without
    // letting anonymous visitors spin up arbitrary environments.
    if (demoMode) {
      setError(
        "This is a live demo — you can explore how environments are created, but saving is disabled. Your workspace already has the vibe-aquarium environment to play with."
      );
      return;
    }
    setSubmitting(true);
    setError("");

    const reposPayload = templateOwnsRepos
      ? selectedTemplate!.repos.map((r) => ({
          id: r.repoId,
          baseBranch: chosenBranch[r.repoId] || null,
        }))
      : Array.from(selectedRepoIds).map((repoId) => ({
          id: repoId,
          baseBranch: chosenBranch[repoId] || null,
        }));

    const scrubbedVars: Record<string, string> = {};
    if (selectedTemplate) {
      for (const v of selectedTemplate.variables) {
        if (v.kind !== "user-input") continue;
        const val = templateVars[v.key];
        if (typeof val === "string") scrubbedVars[v.key] = val;
      }
    }

    const res = await fetch(`/api/workspaces/${id}/envs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title,
        description,
        repos: reposPayload,
        composeFile: templateId ? null : composeFile.trim() || null,
        templateId,
        templateVars: templateId ? scrubbedVars : undefined,
        qaBrowserMode,
        computeTarget,
        ...(computeTarget === "fargate" ? { fargateDestination, ...(fargateDestination === "managed" ? { managedSizeId } : {}) } : {}),
        ...(templateId
          ? {}
          : {
              routingMode,
              routingBaseDomain:
                routingMode === "subdomain"
                  ? routingBaseDomain.trim() || null
                  : null,
            }),
      }),
    });

    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      setError(d.error || "Failed to create environment");
      setSubmitting(false);
      return;
    }

    const { id: envId } = await res.json();

    if (stagedAssets.length > 0) {
      const fd = new FormData();
      for (const a of stagedAssets) {
        fd.append("files", new File([a.file], a.path, { type: a.file.type }));
      }
      const uploadRes = await fetch(
        `/api/workspaces/${id}/envs/${envId}/assets`,
        { method: "POST", body: fd }
      );
      if (!uploadRes.ok) {
        const msg = await uploadRes.text().catch(() => "Asset upload failed");
        setError(
          `Env created, but uploading assets failed: ${msg || "server error"}. You can re-upload from the env page.`
        );
        setSubmitting(false);
        router.push(`/workspaces/${id}/environments/${envId}`);
        return;
      }
    }

    router.push(`/workspaces/${id}/environments/${envId}`);
  }

  if (!advanced) {
    return (
      <form onSubmit={handleSubmit} className="h-full overflow-auto">
        <div className="mx-auto w-full max-w-xl p-6 sm:py-12">
          <div className="rounded-lg border border-border/60 bg-card shadow-sm">
            <div className="border-b border-border/60 px-6 py-5">
              <h1 className="text-base font-medium">New environment</h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {demoMode
                  ? "Demo — explore how environments are created (saving is disabled)."
                  : "Pick what you're working on and give it a name. Everything else is set up for you."}
              </p>
            </div>

            <div className="space-y-5 px-6 py-6">
              {demoMode && (
                <div className="rounded-md border border-primary/30 bg-primary/5 px-4 py-3 text-sm">
                  <span className="font-medium">
                    Demo version — creating environments is disabled.
                  </span>{" "}
                  <span className="text-muted-foreground">
                    Explore the form to see how it works, then try the ready-made
                    environment already in your workspace.
                  </span>
                </div>
              )}
              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              <div className="space-y-2">
                <Label>What are you working on?</Label>
                {templates === null ? (
                  <Skeleton className="h-9 rounded-md" />
                ) : templates.length === 1 ? (
                  // One template is not a choice. A dropdown implies there is
                  // something else behind it, and opening it to find the same
                  // single row reads as a half-built screen. State it instead.
                  <div className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-3 py-2">
                    <Check className="size-4 shrink-0 text-primary" />
                    <span className="text-sm font-medium">{templates[0].name}</span>
                  </div>
                ) : (
                  <Select
                    value={templateId ?? ""}
                    onValueChange={(v) => setTemplateId(v || null)}
                  >
                    <SelectTrigger>
                      <SelectValue>
                        {selectedTemplate
                          ? selectedTemplate.name
                          : "Choose a template…"}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {templates.map((t) => (
                        <SelectItem key={t.id} value={t.id}>
                          {t.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                {selectedTemplate?.description && (
                  <p className="text-xs text-muted-foreground">
                    {selectedTemplate.description}
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="simple-title">Name</Label>
                <Input
                  id="simple-title"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="checkout-redesign"
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="simple-description">
                  Description{" "}
                  <span className="font-normal text-muted-foreground">
                    (optional)
                  </span>
                </Label>
                <Textarea
                  id="simple-description"
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="What do you want to build or change?"
                />
              </div>

              {/* Only the inputs the template author marked required. The
                  optional ones live in advanced, where there's room to explain
                  them. */}
              {requiredTemplateInputs.map((v) => (
                <div key={v.key} className="space-y-2">
                  <Label htmlFor={`simple-tvar-${v.key}`}>
                    {v.label || v.key}
                  </Label>
                  <Input
                    id={`simple-tvar-${v.key}`}
                    required
                    value={templateVars[v.key] ?? ""}
                    onChange={(e) =>
                      setTemplateVars((prev) => ({
                        ...prev,
                        [v.key]: e.target.value,
                      }))
                    }
                    placeholder={v.defaultValue || v.key}
                  />
                  {v.description && (
                    <p className="text-xs text-muted-foreground">
                      {v.description}
                    </p>
                  )}
                </div>
              ))}
            </div>

            <div className="flex items-center gap-3 border-t border-border/60 px-6 py-4">
              <Button
                type="button"
                variant="outline"
                render={<Link href={`/workspaces/${id}`} />}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                className="flex-1"
                disabled={submitting || (!simpleCanSubmit && !demoMode)}
              >
                {submitting && <Loader2 className="size-4 animate-spin" />}
                {submitting ? "Creating…" : "Create environment"}
              </Button>
            </div>
          </div>

          {/* The escape hatch, deliberately quiet: anyone who needs it knows
              the words, and anyone who doesn't shouldn't be invited in. */}
          <div className="mt-4 text-center">
            <button
              type="button"
              onClick={() => setAdvanced(true)}
              className="text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
            >
              Set up manually instead — repos, branches, custom compose
            </button>
          </div>
        </div>
      </form>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="h-full">
      <IdeShell
        header={
          <>
            <div className="flex-1 min-w-0">
              <div className="text-sm font-mono font-medium">New environment</div>
              <div className="text-xs text-muted-foreground truncate">
                {demoMode
                  ? "Demo — explore how environments are created (saving is disabled)."
                  : "A self-contained piece of work — a feature, a fix, an experiment."}
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setAdvanced(false)}
            >
              Simple setup
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              render={<Link href={`/workspaces/${id}`} />}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={submitting || (!canSubmit && !demoMode)}
            >
              {submitting && <Loader2 className="size-4 animate-spin" />}
              {submitting ? "Creating…" : "Create environment"}
            </Button>
          </>
        }
        sidebar={
          <SidebarNav
            sections={sections}
            activeKey={effectiveSection}
            onSelect={setActiveSection}
            files={
              templateId
                ? undefined
                : {
                    composePresent: composeFile.trim().length > 0,
                    assetCount: stagedAssets.length,
                    onOpenAdvanced: () => setActiveSection("advanced"),
                  }
            }
          />
        }
        ai={<AiPanelStub />}
        center={
          <div className="max-w-3xl mx-auto p-6 sm:p-8 space-y-6">
            {demoMode && (
              <div className="rounded-md border border-primary/30 bg-primary/5 px-4 py-3 text-sm">
                <span className="font-medium">
                  Demo version — creating environments is disabled.
                </span>{" "}
                <span className="text-muted-foreground">
                  Explore the form to see how it works, then try the ready-made
                  environment already in your workspace.
                </span>
              </div>
            )}
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}

            {effectiveSection === "basics" && (
              <BasicsSection
                templates={templates}
                templateId={templateId}
                setTemplateId={setTemplateId}
                selectedTemplate={selectedTemplate}
                title={title}
                setTitle={setTitle}
                description={description}
                setDescription={setDescription}
              />
            )}

            {effectiveSection === "code" && (
              <CodeSection
                workspaceId={id}
                repos={repos}
                templateOwnsRepos={templateOwnsRepos}
                selectedTemplate={selectedTemplate}
                selectedRepoIds={selectedRepoIds}
                branchInfo={branchInfo}
                chosenBranch={chosenBranch}
                setChosenBranch={setChosenBranch}
                toggleRepo={toggleRepo}
                templateVars={templateVars}
                setTemplateVars={setTemplateVars}
              />
            )}

            {effectiveSection === "runtime" && (
              <RuntimeSection
                hasTemplate={!!selectedTemplate}
                qaBrowserMode={qaBrowserMode}
                setQaBrowserMode={setQaBrowserMode}
                computeTarget={computeTarget}
                setComputeTarget={target => {
                  setComputeTarget(target);
                  if (target === "fargate" && !selectedTemplate) setRoutingMode("subdomain");
                }}
                localAllowed={managedOptions?.localAllowed !== false}
                destinationControl={computeTarget === "fargate" ? <fieldset className="space-y-3 rounded-md border border-border/60 bg-card/30 p-4">
                  <legend className="px-1 font-mono text-sm">AWS execution destination</legend>
                  <p className="text-xs text-muted-foreground">Fixed after creation. Each environment can use a different destination.</p>
                  <label className="flex gap-2 text-sm"><input type="radio" name="fargate-destination" checked={fargateDestination === "byoc"} onChange={() => setFargateDestination("byoc")} />Customer AWS (BYOC)</label>
                  <p className="text-xs text-muted-foreground">Your connected AWS account pays AWS directly. WithVibe compute charge is zero; platform subscription is separate.</p>
                  {(managedOptions || managedOptionsFailed) && <>
                    <label className="flex gap-2 text-sm"><input type="radio" name="fargate-destination" checked={fargateDestination === "managed"} onChange={() => setFargateDestination("managed")} />WithVibe-managed AWS{managedOptions?.ready ? "" : " — starts blocked"}</label>
                    {!managedOptions?.ready && <p role="status" className="text-xs text-amber-500">{managedOptions?.reasons.length ? managedOptions.reasons.map(reason => reason.replaceAll("_", " ")).join(" · ") : "Managed configuration or approved pricing is unavailable."}</p>}
                    {fargateDestination === "managed" && <>
                      {managedOptions?.internalTest && <p className="text-xs text-amber-500">Operator-scoped internal test; no real customer charges.</p>}
                      <label className="block text-xs">Approved size and rate<select className="mt-2 block w-full rounded-md border border-border bg-background p-2" value={managedSizeId} onChange={event => setManagedSizeId(event.target.value)} disabled={!managedOptions?.ready}>
                        <option value="">{managedOptions?.sizes.length ? "Select a size" : "No approved sizes / rates configured"}</option>
                        {managedOptions?.sizes.map(size => <option key={size.sizeId} value={size.sizeId}>{size.sizeId} · {size.cpu / 1024} vCPU · {size.memoryMiB} MiB · {formatBillingMoney(size.microMinorPerMinute, size.currency)} / min</option>)}
                      </select></label>
                      <p className="text-xs text-muted-foreground">Runtime estimates use provider-confirmed running time, including while your browser is closed. Late events can change estimates. Customer compute billing remains disabled during the internal test. Your AI key is separate.</p>
                      <p className="text-xs text-muted-foreground">Storage: {managedOptions?.storagePolicy ?? "Not configured; persistence and storage allowance are unconfirmed."}</p>
                    </>}
                  </>}
                </fieldset> : null}
                routingMode={routingMode}
                routingBaseDomain={routingBaseDomain}
                onRoutingChange={({ routingMode: m, routingBaseDomain: b }) => {
                  setRoutingMode(m);
                  setRoutingBaseDomain(b);
                }}
              />
            )}

            {effectiveSection === "advanced" && !templateId && (
              <AdvancedSection
                composeFile={composeFile}
                setComposeFile={setComposeFile}
                stagedAssets={stagedAssets}
                setStagedAssets={setStagedAssets}
              />
            )}
          </div>
        }
      />
    </form>
  );
}

function SectionHeader({
  title,
  description,
}: {
  title: string;
  description?: string;
}) {
  return (
    <div className="space-y-1 mb-6">
      <h2 className="text-lg font-mono font-medium">{title}</h2>
      {description && (
        <p className="text-xs text-muted-foreground">{description}</p>
      )}
    </div>
  );
}

function BasicsSection({
  templates,
  templateId,
  setTemplateId,
  selectedTemplate,
  title,
  setTitle,
  description,
  setDescription,
}: {
  templates: TemplateSummary[] | null;
  templateId: string | null;
  setTemplateId: (id: string | null) => void;
  selectedTemplate: TemplateSummary | null;
  title: string;
  setTitle: (v: string) => void;
  description: string;
  setDescription: (v: string) => void;
}) {
  return (
    <section>
      <SectionHeader
        title="Basics"
        description="Pick a template (or bring your own compose) and give this env a name."
      />
      <div className="space-y-5">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-2">
            <Label>Template</Label>
            {templates === null ? (
              <Skeleton className="h-9 rounded-md" />
            ) : (
              <Select
                value={templateId ?? "__none__"}
                onValueChange={(v) =>
                  setTemplateId(v === "__none__" ? null : v)
                }
              >
                <SelectTrigger className="font-mono">
                  <SelectValue>
                    {selectedTemplate ? selectedTemplate.name : "None"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">None</SelectItem>
                  {templates.map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      {t.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <p className="text-xs text-muted-foreground">
              {selectedTemplate?.description ? (
                <span className="italic">{selectedTemplate.description}</span>
              ) : (
                <>
                  Pre-configured stack. Pick{" "}
                  <span className="font-mono text-foreground">None</span> to
                  bring your own compose.
                </>
              )}
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="title">Name</Label>
            <Input
              id="title"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="dark-mode-toggle"
              className="font-mono"
            />
          </div>
        </div>

        <div className="space-y-2">
          <Label htmlFor="description">
            What is this environment about?
          </Label>
          <Textarea
            id="description"
            rows={4}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Describe the goal, constraints, what done looks like."
          />
        </div>
      </div>
    </section>
  );
}

function CodeSection({
  workspaceId,
  repos,
  templateOwnsRepos,
  selectedTemplate,
  selectedRepoIds,
  branchInfo,
  chosenBranch,
  setChosenBranch,
  toggleRepo,
  templateVars,
  setTemplateVars,
}: {
  workspaceId: string;
  repos: Repo[] | null;
  templateOwnsRepos: boolean;
  selectedTemplate: TemplateSummary | null;
  selectedRepoIds: Set<string>;
  branchInfo: Record<string, BranchInfo>;
  chosenBranch: Record<string, string | null>;
  setChosenBranch: React.Dispatch<
    React.SetStateAction<Record<string, string | null>>
  >;
  toggleRepo: (id: string) => void;
  templateVars: Record<string, string>;
  setTemplateVars: React.Dispatch<
    React.SetStateAction<Record<string, string>>
  >;
}) {
  const userInputs =
    selectedTemplate?.variables.filter((v) => v.kind === "user-input") ?? [];
  return (
    <section>
      <SectionHeader
        title="Code"
        description={
          templateOwnsRepos
            ? "Repositories are set by the template. Override base branches or fill in template inputs below."
            : "Pick which repos this env should clone, and a base branch for each."
        }
      />
      <div className="space-y-6">
        <div className="space-y-2">
          <Label>Repositories &amp; base branches</Label>
          {templateOwnsRepos ? (
            <div className="rounded-md border divide-y divide-border/60">
              {selectedTemplate!.repos.map((r) => {
                const info = branchInfo[r.repoId];
                const repoMeta = repos?.find((x) => x.id === r.repoId);
                const ready = repoMeta?.cloneStatus === "ready";
                return (
                  <div
                    key={r.repoId}
                    className="flex items-center gap-3 px-3 py-2"
                  >
                    <span className="text-sm font-mono">{r.repo.name}</span>
                    <div className="ml-auto w-48">
                      {!ready ? (
                        <span className="text-xs text-muted-foreground font-mono">
                          {repoMeta
                            ? `branch picker disabled — clone ${repoMeta.cloneStatus}`
                            : "loading…"}
                        </span>
                      ) : info?.loading ? (
                        <Skeleton className="h-8 rounded-md" />
                      ) : (
                        <BranchCombobox
                          branches={info?.branches || []}
                          value={chosenBranch[r.repoId] || null}
                          defaultBranch={info?.defaultBranch}
                          onValueChange={(v) =>
                            setChosenBranch((prev) => ({
                              ...prev,
                              [r.repoId]: v,
                            }))
                          }
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : repos === null ? (
            <Skeleton className="h-24 rounded-md" />
          ) : repos.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No repositories yet.{" "}
              <Link
                href={`/workspaces/${workspaceId}/settings/repos`}
                className="text-primary hover:underline"
              >
                Add one
              </Link>
              .
            </p>
          ) : (
            <div className="rounded-md border divide-y divide-border/60 max-h-80 overflow-auto">
              {repos.map((r) => {
                const checked = selectedRepoIds.has(r.id);
                const info = branchInfo[r.id];
                const ready = r.cloneStatus === "ready";
                return (
                  <div
                    key={r.id}
                    className="flex items-center gap-3 px-3 py-2"
                  >
                    <Checkbox
                      id={`repo-${r.id}`}
                      checked={checked}
                      onCheckedChange={() => toggleRepo(r.id)}
                    />
                    <label
                      htmlFor={`repo-${r.id}`}
                      className={
                        ready
                          ? "text-sm font-mono cursor-pointer"
                          : "text-sm font-mono text-muted-foreground cursor-pointer"
                      }
                    >
                      {r.name}
                    </label>
                    {!ready && (
                      <Badge variant="outline" className="text-xs">
                        {r.cloneStatus}
                      </Badge>
                    )}
                    {r.defaultForNewEnvs && (
                      <Badge variant="secondary" className="text-xs font-mono">
                        default
                      </Badge>
                    )}
                    <div className="ml-auto w-48">
                      {!checked ? (
                        <BranchCombobox
                          branches={[]}
                          value={null}
                          disabled
                          placeholder="Select repo first"
                          onValueChange={() => {}}
                        />
                      ) : !ready ? (
                        <span className="text-xs text-muted-foreground font-mono">
                          branch picker disabled — clone {r.cloneStatus}
                        </span>
                      ) : !info || info.loading ? (
                        <Skeleton className="h-8 rounded-md" />
                      ) : (
                        <BranchCombobox
                          branches={info.branches || []}
                          value={chosenBranch[r.id] || null}
                          defaultBranch={info.defaultBranch}
                          onValueChange={(v) =>
                            setChosenBranch((prev) => ({
                              ...prev,
                              [r.id]: v,
                            }))
                          }
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {selectedTemplate && (
          <div className="space-y-3 rounded-md border border-border/60 bg-card/30 p-4">
            <div className="space-y-1">
              <Label className="font-mono text-sm">Template inputs</Label>
              <p className="text-xs text-muted-foreground">
                Fields the template author left for you to fill in. Everything
                else is resolved automatically.
              </p>
            </div>
            {userInputs.length === 0 ? (
              <p className="text-xs text-muted-foreground italic">
                This template has no user inputs.
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {userInputs.map((v) => (
                  <div key={v.key} className="space-y-1.5">
                    <Label htmlFor={`tvar-${v.key}`} className="text-xs">
                      {v.label || v.key}
                      {v.required && (
                        <span className="text-destructive ml-1">*</span>
                      )}
                    </Label>
                    <Input
                      id={`tvar-${v.key}`}
                      required={v.required}
                      value={templateVars[v.key] ?? ""}
                      onChange={(e) =>
                        setTemplateVars((prev) => ({
                          ...prev,
                          [v.key]: e.target.value,
                        }))
                      }
                      placeholder={v.defaultValue || v.key}
                      className="font-mono"
                    />
                    {v.description && (
                      <p className="text-[11px] text-muted-foreground">
                        {v.description}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function RuntimeSection({
  hasTemplate,
  qaBrowserMode,
  setQaBrowserMode,
  computeTarget,
  setComputeTarget,
  destinationControl,
  localAllowed,
  routingMode,
  routingBaseDomain,
  onRoutingChange,
}: {
  hasTemplate: boolean;
  qaBrowserMode: "sidecar" | "user_browser";
  setQaBrowserMode: (v: "sidecar" | "user_browser") => void;
  computeTarget: ComputeTarget;
  setComputeTarget: (v: ComputeTarget) => void;
  destinationControl: React.ReactNode;
  localAllowed: boolean;
  routingMode: RoutingMode;
  routingBaseDomain: string;
  onRoutingChange: (next: {
    routingMode: RoutingMode;
    routingBaseDomain: string;
  }) => void;
}) {
  return (
    <section>
      <SectionHeader
        title="Runtime"
        description="Where the env runs, how it's reached, and where the QA agent runs its browser."
      />
      <div className="space-y-6">
        <div className="space-y-3 rounded-md border border-border/60 bg-card/30 p-4">
          <div>
            <Label className="font-mono text-sm">Compute target</Label>
            <p className="text-xs text-muted-foreground mt-1">
              Where this env&apos;s containers run. Fixed once the env is
              created — pre-selected from the workspace default.
            </p>
          </div>
          <div className="space-y-2">
            {COMPUTE_TARGET_CHOICES.map((opt) => (
              <label
                key={opt.id}
                className={`flex items-start gap-3 text-xs ${
                  opt.available && (opt.id !== "local" || localAllowed)
                    ? "cursor-pointer"
                    : "cursor-not-allowed opacity-60"
                }`}
              >
                <input
                  type="radio"
                  name="compute-target"
                  value={opt.id}
                  checked={computeTarget === opt.id}
                  onChange={() => setComputeTarget(opt.id)}
                  disabled={!opt.available || (opt.id === "local" && !localAllowed)}
                  className="mt-0.5"
                />
                <span>
                  <span className="font-mono">{opt.label}</span>
                  {!opt.available && (
                    <span className="ml-1.5 text-muted-foreground">(soon)</span>
                  )}
                  <span className="block text-muted-foreground mt-0.5">
                    {opt.hint}
                    {opt.id === "local" && !localAllowed && " Local compute is not allowed for this workspace."}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </div>
        {destinationControl}
        <div className="space-y-3 rounded-md border border-border/60 bg-card/30 p-4">
          <div>
            <Label className="font-mono text-sm">QA browser</Label>
            <p className="text-xs text-muted-foreground mt-1">
              {hasTemplate
                ? "Set by the selected template — can't be changed per-env."
                : "Where the QA agent runs the browser when it tests this env."}
            </p>
          </div>
          <div className="space-y-2">
            <label
              className={`flex items-start gap-3 text-xs ${
                hasTemplate ? "cursor-not-allowed opacity-60" : "cursor-pointer"
              }`}
            >
              <input
                type="radio"
                name="qa-browser-mode"
                value="sidecar"
                checked={qaBrowserMode === "sidecar"}
                onChange={() => setQaBrowserMode("sidecar")}
                disabled={hasTemplate}
                className="mt-0.5"
              />
              <span>
                <span className="font-mono">Sidecar (default)</span>
                <br />
                <span className="text-muted-foreground">
                  Headless Chromium runs in a Docker container, streamed to you
                  over VNC. Isolated from your real browser, works unattended.
                </span>
              </span>
            </label>
            <label
              className={`flex items-start gap-3 text-xs ${
                hasTemplate ? "cursor-not-allowed opacity-60" : "cursor-pointer"
              }`}
            >
              <input
                type="radio"
                name="qa-browser-mode"
                value="user_browser"
                checked={qaBrowserMode === "user_browser"}
                onChange={() => setQaBrowserMode("user_browser")}
                disabled={hasTemplate}
                className="mt-0.5"
              />
              <span>
                <span className="font-mono">My browser (extension)</span>
                <br />
                <span className="text-muted-foreground">
                  The agent drives a tab in your real Chrome via the WithVibe
                  extension. Faster, uses your real login — but shows
                  Chrome&apos;s &quot;extension is debugging&quot; banner and
                  only works while you&apos;re here.
                </span>
              </span>
            </label>
          </div>
        </div>

        <div className="space-y-3 rounded-md border border-border/60 bg-card/30 p-4">
          <div>
            <Label className="font-mono text-sm">Routing</Label>
          </div>
          <RoutingModeFields
            routingMode={routingMode}
            routingBaseDomain={routingBaseDomain}
            onChange={onRoutingChange}
            disabled={hasTemplate}
            portDisabled={computeTarget === "fargate"}
            disabledReason={
              hasTemplate
                ? "Set by the selected template — can't be changed per-env."
                : undefined
            }
          />
          {computeTarget === "fargate" && hasTemplate && routingMode !== "subdomain" && <p role="alert" className="text-xs text-amber-500">This template uses Port routing and cannot run on Fargate. Choose a template with Subdomain routing.</p>}
        </div>
      </div>
    </section>
  );
}

function AdvancedSection({
  composeFile,
  setComposeFile,
  stagedAssets,
  setStagedAssets,
}: {
  composeFile: string;
  setComposeFile: (v: string) => void;
  stagedAssets: { path: string; file: File }[];
  setStagedAssets: React.Dispatch<
    React.SetStateAction<{ path: string; file: File }[]>
  >;
}) {
  return (
    <section>
      <SectionHeader
        title="Advanced"
        description="Custom docker-compose and extra files. Phase 2-3 will move these into a proper file tree + Monaco editor."
      />
      <div className="space-y-6">
        <div className="space-y-2">
          <Label>Custom docker-compose (optional)</Label>
          <p className="text-xs text-muted-foreground">
            Overrides any compose found in attached repos. Runs from the
            workspace dir, so services reference repos as{" "}
            <code className="font-mono text-foreground">./repo-name</code>.
            Leave empty to let the DevOps agent detect / generate one.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                const el = document.getElementById(
                  "compose-file-input"
                ) as HTMLInputElement | null;
                el?.click();
              }}
            >
              Upload compose file
            </Button>
            {composeFile && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setComposeFile("")}
              >
                Clear
              </Button>
            )}
          </div>
          <input
            id="compose-file-input"
            type="file"
            accept=".yml,.yaml,application/yaml,text/yaml,text/plain"
            className="hidden"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (!f) return;
              const text = await f.text();
              setComposeFile(text);
            }}
          />
          <Textarea
            rows={10}
            spellCheck={false}
            value={composeFile}
            onChange={(e) => setComposeFile(e.target.value)}
            placeholder={`services:\n  app:\n    build: ./my-repo\n    ports:\n      - "3000:3000"`}
            className="font-mono text-xs"
          />
        </div>

        <div className="space-y-2">
          <Label>Extra files / folders (optional)</Label>
          <p className="text-xs text-muted-foreground">
            Land under{" "}
            <code className="font-mono text-foreground">./assets/</code> at the
            env root. Reference them in the compose as{" "}
            <code className="font-mono text-foreground">
              ./assets/db/schema.sql
            </code>{" "}
            etc. Folder structure is preserved.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                const el = document.getElementById(
                  "asset-files-input"
                ) as HTMLInputElement | null;
                el?.click();
              }}
            >
              Add files
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                const el = document.getElementById(
                  "asset-folder-input"
                ) as HTMLInputElement | null;
                el?.click();
              }}
            >
              Add folder
            </Button>
          </div>
          <input
            id="asset-files-input"
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              const list = Array.from(e.target.files ?? []);
              setStagedAssets((prev) => [
                ...prev,
                ...list.map((f) => ({ path: f.name, file: f })),
              ]);
              e.target.value = "";
            }}
          />
          <input
            id="asset-folder-input"
            type="file"
            multiple
            className="hidden"
            // Set folder-mode attributes imperatively — JSX forwards
            // `webkitdirectory=""` inconsistently across React/Next versions.
            ref={(el) => {
              if (!el) return;
              el.setAttribute("webkitdirectory", "");
              el.setAttribute("directory", "");
            }}
            onChange={(e) => {
              const list = Array.from(e.target.files ?? []);
              setStagedAssets((prev) => [
                ...prev,
                ...list.map((f) => ({
                  path:
                    (f as File & { webkitRelativePath?: string })
                      .webkitRelativePath || f.name,
                  file: f,
                })),
              ]);
              e.target.value = "";
            }}
          />
          {stagedAssets.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs font-mono">
              {stagedAssets.map((a, i) => (
                <li
                  key={i}
                  className="flex items-center justify-between gap-2 rounded border px-2 py-1"
                >
                  <span className="truncate" title={a.path}>
                    {a.path}
                  </span>
                  <span className="text-muted-foreground shrink-0">
                    {formatBytes(a.file.size)}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setStagedAssets((prev) => prev.filter((_, j) => j !== i))
                    }
                    className="text-destructive hover:underline shrink-0"
                  >
                    <X className="size-3" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
