import { pendingDeliveryHeaders } from "@pi-spore/mod-agents/server";
import { providerApprovalBlocker } from "@pi-spore/mod-attention/server";
import { hermesBlocker } from "@pi-spore/mod-hermes/server";
import { providerApplyBlocker } from "@pi-spore/mod-providers/server";
import type { StartupReads } from "@pi-spore/module-api";

export function hermesRetirementBlocker(reads: StartupReads) {
  return hermesBlocker(reads, pendingDeliveryHeaders(reads));
}

export function providersRetirementBlocker(reads: StartupReads) {
  return (
    providerApplyBlocker(reads) ?? providerApprovalBlocker(reads, pendingDeliveryHeaders(reads))
  );
}
