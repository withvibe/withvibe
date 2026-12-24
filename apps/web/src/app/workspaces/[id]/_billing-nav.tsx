"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CreditCard } from "lucide-react";
import { usePathname } from "next/navigation";
import { SidebarMenuItem, SidebarMenuButton } from "@/components/ui/sidebar";

/** Optional Cloud capability: OSS 404 or any failed probe leaves navigation unchanged. */
export function BillingNav({ workspaceId, role }: { workspaceId: string; role: "admin" | "member" }) {
  const [availableFor, setAvailableFor] = useState<string | null>(null);
  const pathname = usePathname();
  useEffect(() => {
    if (role !== "admin") return;
    const controller = new AbortController();
    void fetch(`/api/workspaces/${workspaceId}/billing/stripe-test/status`, {
      cache: "no-store", signal: controller.signal,
    }).then(async response => {
      if (!response.ok) return;
      const status = await response.json();
      if (!controller.signal.aborted && status.testMode === true && status.managedEnabled === false) setAvailableFor(workspaceId);
    }).catch(() => {});
    return () => controller.abort();
  }, [workspaceId, role]);
  if (role !== "admin" || availableFor !== workspaceId) return null;
  const href = `/workspaces/${workspaceId}/billing`;
  return <SidebarMenuItem><SidebarMenuButton render={<Link href={href} />} isActive={pathname === href}><CreditCard /><span>Billing</span></SidebarMenuButton></SidebarMenuItem>;
}
