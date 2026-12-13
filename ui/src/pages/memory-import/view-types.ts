import type {
  MigrationsMemoryApplyResult,
  MigrationsMemoryPlanResult,
} from "../../../../packages/gateway-protocol/src/schema/migrations.js";
import type { GatewayAgentRow } from "../../../../src/shared/session-types.js";
import type { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import type { createCollectionReaderHistory } from "./collection-reader-history.ts";

export type MemoryImportViewProps = {
  connected: boolean;
  canAdmin: boolean;
  actorAuth: Parameters<typeof hasOperatorAdminAccess>[0];
  agents: GatewayAgentRow[];
  selectedAgentId: string | null;
  plan: MigrationsMemoryPlanResult | null;
  readPlan: () => MigrationsMemoryPlanResult | null;
  readScope: object;
  collectionReaders?: ReturnType<typeof createCollectionReaderHistory>;
  loading: boolean;
  error: string | null;
  replaceExisting: boolean;
  selectedByProvider: Record<string, string[]>;
  applyingProviderId: string | null;
  pendingProviderId: string | null;
  lastResults: Record<string, MigrationsMemoryApplyResult>;
  onSelectAgent: (agentId: string) => void;
  onReplaceExisting: (enabled: boolean) => void;
  onRefresh: () => void;
  onToggleCollection: (providerId: string, itemIds: readonly string[], selected: boolean) => void;
  onRequestImport: (providerId: string) => void;
  onConfirmImport: () => void;
  onCancelImport: () => void;
};
