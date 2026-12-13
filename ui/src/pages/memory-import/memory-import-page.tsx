import { ErrorCodes, isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { action, createMemo, createOptimistic, onSettled } from "solid-js";
import type {
  MigrationsMemoryApplyResult,
  MigrationsMemoryPlanResult,
} from "../../../../packages/gateway-protocol/src/schema/migrations.js";
import { subtitleForRoute, titleForRoute } from "../../app-navigation.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { SettingsPageHeader, LearnMoreLink } from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { registerRouteSubtitlesEnglish } from "../../i18n/locales/en-route-subtitles.ts";
import { listSelectableAgents } from "../../lib/agents/display.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { createPageRequest } from "../../lib/page-request.ts";
import { projectAgentSelection, projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectAgents } from "../../lib/reactive/domain-capabilities.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { projectMutableSource } from "../../lib/reactive/projection.ts";
import { showToast } from "../../lib/toast.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { createCollectionReaderHistory } from "./collection-reader-history.ts";
import { memoryImportDestination } from "./destination.ts";
import type { MemoryImportClient, MemoryImportState } from "./memory-import-state.ts";
import { MemoryImport } from "./view.tsx";

registerRouteSubtitlesEnglish();

const MEMORY_IMPORT_DOCS_URL = "https://docs.openclaw.ai/install/migrating";

function showMemoryWriteError(error: unknown) {
  const code = isGatewayProtocolResponseError(error) ? error.gatewayCode : null;
  if (code === ErrorCodes.FORBIDDEN) {
    showToast({
      severity: "error",
      message: t("memoryImport.actionToast.importForbidden"),
      description: t("memoryImport.actionToast.checkAccess"),
    });
    return;
  }
  if (code === ErrorCodes.INVALID_REQUEST) {
    showToast({
      severity: "error",
      message: t("memoryImport.actionToast.importRejected"),
      description: t("memoryImport.actionToast.reviewImportPlan"),
    });
    return;
  }
  showToast({
    severity: "error",
    message: t("memoryImport.actionToast.importUnconfirmed"),
    description: t("memoryImport.actionToast.checkImportDestination"),
  });
}

export function MemoryImportPage() {
  const context = useApplication();
  const gateway = projectGateway(context.gateway);
  const agents = projectAgents(context.agents);
  const selection = projectAgentSelection(context.agentSelection);
  const destination = memoryImportDestination(context);
  const collectionReaders = createCollectionReaderHistory(
    () => gatewayPresentationScope(context.gateway).key,
  );
  let presentationScopeKey = gatewayPresentationScope(context.gateway).key;
  const state: MemoryImportState = {
    replaceExisting: false,
    selectedByProvider: {},
    applyingProviderId: null,
    pendingImport: null,
    lastResults: {},
  };
  const source = projectMutableSource(state, (value) => value);
  const publish = source.publish;
  let presentationLifetime = Promise.withResolvers<void>();
  let planReceipt: { promise: Promise<void> } | null = null;
  function retirePresentation() {
    presentationLifetime.resolve();
    presentationLifetime = Promise.withResolvers<void>();
  }
  let applyEpoch = 0;
  let planError: string | null = null;
  let workspaceAuthorized = false;
  let lastPlanValue: {
    client: MemoryImportClient;
    agentId: string;
    overwrite: boolean;
    scopeKey: number;
    plan: MigrationsMemoryPlanResult;
  } | null = null;
  const read = <K extends keyof typeof state>(key: K) => {
    source.revision();
    return state[key];
  };

  const planRequest = createPageRequest(publish, {
    task: async (scope: Omit<NonNullable<typeof lastPlanValue>, "plan">, { signal }) => ({
      ...scope,
      plan: await scope.client.request<MigrationsMemoryPlanResult>(
        "migrations.memory.plan",
        { agentId: scope.agentId, overwrite: scope.overwrite },
        { signal },
      ),
    }),
    onComplete: (value) => {
      if (value.scopeKey !== gatewayPresentationScope(context.gateway).key) {
        return;
      }
      lastPlanValue = value;
      state.selectedByProvider = Object.fromEntries(
        value.plan.providers.map((provider) => [
          provider.providerId,
          provider.items
            .filter(
              (item) =>
                item.status === "planned" &&
                (state.selectedByProvider[provider.providerId]?.includes(item.id) ?? true),
            )
            .map((item) => item.id),
        ]),
      );
    },
    onError: (error) => {
      planError = formatUiError(error, t("memoryImport.errorDetailsUnavailable"));
    },
  });
  async function loadPlan() {
    const snapshot = context.gateway.snapshot;
    const client = snapshot.phase === "connected" ? snapshot.client : null;
    const agentId = currentAgentId();
    const overwrite = state.replaceExisting;
    planError = null;
    if (!client || !canAdmin() || !agentId) {
      planReceipt = null;
      planRequest.reset();
      return;
    }
    planReceipt = {
      promise: planRequest.run({ client, agentId, overwrite, scopeKey: presentationScopeKey }),
    };
    publish();
    await planReceipt.promise;
  }
  let previousPlanArgs:
    | readonly [MemoryImportClient | null, boolean, boolean, string | null, boolean, number]
    | undefined;
  function syncPlan() {
    const next = [
      context.gateway.snapshot.client,
      context.gateway.snapshot.phase === "connected",
      canAdmin(),
      currentAgentId(),
      state.replaceExisting,
      gatewayPresentationScope(context.gateway).key,
    ] as const;
    const previous = previousPlanArgs;
    if (previous?.every((value, index) => value === next[index])) {
      return;
    }
    previousPlanArgs = next;
    const [client, connected, allowed, agentId, overwrite, scopeKey] = next;
    if (previous) {
      const identityChanged = previous[0] !== client || previous[5] !== scopeKey;
      const targetChanged = identityChanged || previous[3] !== agentId;
      const accessLost = connected && !allowed;
      if (targetChanged || previous[4] !== overwrite || accessLost) {
        resetMutationState({
          preserveAttemptedImport:
            !identityChanged &&
            !accessLost &&
            previous[4] === overwrite &&
            (agentId === null || agentId === state.pendingImport?.agentId),
        });
      }
      if (identityChanged || accessLost) {
        lastPlanValue = null;
        workspaceAuthorized = false;
      }
      if (previous[1] !== connected) {
        retirePresentation();
        applyEpoch += 1;
        state.applyingProviderId = null;
      }
    }
    if (connected) {
      workspaceAuthorized = allowed;
    }
    presentationScopeKey = scopeKey;
    void loadPlan();
  }
  onSettled(() => {
    const stops = [context.gateway, context.agents, context.agentSelection].map((owner) =>
      owner.subscribe(syncPlan),
    );
    stops.push(
      context.router.subscribe(() => {
        retirePresentation();
        syncPlan();
        publish();
      }),
    );
    syncPlan();
    return () => {
      stops.forEach((stop) => stop());
      presentationLifetime.resolve();
      applyEpoch += 1;
      planRequest.cancel();
    };
  });
  function currentAgentId(): string | null {
    source.revision();
    agents.read();
    selection.read();
    return destination.read();
  }

  function plan(): MigrationsMemoryPlanResult | null {
    source.revision();
    gateway.read();
    const value = lastPlanValue;
    const snapshot = context.gateway.snapshot;
    const agentId = currentAgentId();
    return value &&
      presentationScopeKey === gatewayPresentationScope(context.gateway).key &&
      value.client === snapshot.client &&
      value.agentId === agentId &&
      value.overwrite === state.replaceExisting
      ? value.plan
      : null;
  }

  function loading(): boolean {
    source.revision();
    return planRequest.pending;
  }
  function planFailure(): string | null {
    source.revision();
    return planError;
  }

  function canAdmin(): boolean {
    source.revision();
    gateway.read();
    const snapshot = context.gateway.snapshot;
    return snapshot.phase === "connected"
      ? hasOperatorAdminAccess(snapshot.hello?.auth ?? null)
      : workspaceAuthorized;
  }

  function resetMutationState(options: { preserveAttemptedImport?: boolean } = {}) {
    retirePresentation();
    const pendingImport =
      options.preserveAttemptedImport && state.pendingImport?.attempted
        ? state.pendingImport
        : null;
    applyEpoch += 1;
    state.selectedByProvider = {};
    state.applyingProviderId = null;
    state.pendingImport = pendingImport;
    state.lastResults = {};
    publish();
  }

  async function refresh(): Promise<void> {
    const agentId = currentAgentId();
    if (context.agents.state.agentsError) {
      await context.agents.refreshList();
      return currentAgentId() === agentId ? loadPlan() : undefined;
    }
    return agentId ? loadPlan() : context.agents.ensureList().then(() => undefined);
  }

  function toggleCollection(providerId: string, itemIds: readonly string[], selected: boolean) {
    const next = new Set(state.selectedByProvider[providerId] ?? []);
    for (const itemId of itemIds) {
      if (selected) {
        next.add(itemId);
      } else {
        next.delete(itemId);
      }
    }
    state.selectedByProvider = { ...state.selectedByProvider, [providerId]: [...next] };
    publish();
  }

  function requestImport(providerId: string) {
    if (context.gateway.snapshot.phase !== "connected" || !canAdmin()) {
      return;
    }
    const agentId = currentAgentId();
    const planFingerprint = plan()?.providers.find(
      (provider) => provider.providerId === providerId,
    )?.planFingerprint;
    const itemIds = state.selectedByProvider[providerId] ?? [];
    if (
      loading() ||
      planFailure() !== null ||
      state.applyingProviderId !== null ||
      !agentId ||
      plan()?.agentId !== agentId ||
      !planFingerprint ||
      itemIds.length === 0
    ) {
      return;
    }
    state.pendingImport = {
      providerId,
      agentId,
      planFingerprint,
      itemIds: [...itemIds],
      overwrite: state.replaceExisting,
      idempotencyKey: generateUUID(),
      attempted: false,
    };
    publish();
  }

  async function confirmImport() {
    if (
      context.gateway.snapshot.phase !== "connected" ||
      !canAdmin() ||
      state.applyingProviderId !== null
    ) {
      return;
    }
    const pending = state.pendingImport;
    const snapshot = context.gateway.snapshot;
    if (
      !pending ||
      !snapshot.client ||
      currentAgentId() !== pending.agentId ||
      plan()?.agentId !== pending.agentId
    ) {
      return;
    }
    const attemptedImport = { ...pending, attempted: true };
    const client = snapshot.client;
    state.pendingImport = attemptedImport;
    const epoch = ++applyEpoch;
    const presentation = presentationLifetime;
    state.applyingProviderId = attemptedImport.providerId;
    publish();
    try {
      const result = await client.request<MigrationsMemoryApplyResult>("migrations.memory.apply", {
        idempotencyKey: attemptedImport.idempotencyKey,
        agentId: attemptedImport.agentId,
        providerId: attemptedImport.providerId,
        planFingerprint: attemptedImport.planFingerprint,
        itemIds: attemptedImport.itemIds,
        overwrite: attemptedImport.overwrite,
      });
      if (
        epoch !== applyEpoch ||
        context.gateway.snapshot.phase !== "connected" ||
        context.gateway.snapshot.client !== client ||
        currentAgentId() !== attemptedImport.agentId
      ) {
        return;
      }
      state.lastResults = { ...state.lastResults, [attemptedImport.providerId]: result };
      state.pendingImport = null;
      await refresh();
    } catch (error) {
      if (
        epoch === applyEpoch &&
        presentation === presentationLifetime &&
        state.pendingImport === attemptedImport
      ) {
        showMemoryWriteError(error);
      }
    } finally {
      if (epoch === applyEpoch) {
        state.applyingProviderId = null;
        publish();
      }
    }
  }

  const presentationScope = createMemo(() => {
    source.revision();
    return presentationLifetime;
  });
  const presentation = createMemo(() => {
    const retired = presentationScope().promise;
    const [importing, setImporting] = createOptimistic<string | null>(null);
    return { retired, importing, setImporting };
  });
  const admittedPlan = createMemo(() => {
    source.revision();
    return planReceipt;
  });
  const acceptedPlan = createMemo(plan);
  const planErrorValue = createMemo(planFailure);
  const planRead = createMemo(() => {
    const pending = admittedPlan()?.promise;
    const value = acceptedPlan();
    const error = planErrorValue();
    const retired = presentationScope().promise;
    if (!loading()) {
      if (!value && error) {
        throw new Error(error);
      }
      return value;
    }
    return pending
      ? Promise.race([pending, retired]).then(() => {
          const result = plan();
          if (!result && planError) {
            throw new Error(planError);
          }
          return result;
        })
      : value;
  });
  const presentMutation = action(function* (
    current: ReturnType<typeof presentation>,
    pending: Promise<void>,
    providerId: string | null,
  ) {
    if (current.retired === presentationLifetime.promise) {
      current.setImporting(providerId);
    }
    yield Promise.race([pending, current.retired]);
  });
  async function importMemory() {
    const current = presentation();
    const pending = confirmImport();
    const providerId = state.applyingProviderId;
    if (providerId === null) {
      return pending;
    }
    await Promise.resolve();
    return presentMutation(current, pending, providerId);
  }

  return (
    <openclaw-memory-import-page>
      <SettingsPageHeader
        title={titleForRoute("memory-import")}
        subtitle={
          <>
            {subtitleForRoute("memory-import")} <LearnMoreLink url={MEMORY_IMPORT_DOCS_URL} />
          </>
        }
      />
      <SettingsWorkspace>
        <MemoryImport
          connected={gateway.read().snapshot.phase === "connected"}
          canAdmin={canAdmin()}
          actorAuth={gateway.read().snapshot.hello?.auth ?? null}
          agents={listSelectableAgents(agents.read().agentsList?.agents ?? [])}
          selectedAgentId={currentAgentId()}
          plan={plan()}
          readPlan={planRead}
          readScope={presentationScope()}
          collectionReaders={collectionReaders}
          loading={loading() || agents.read().agentsLoading}
          error={
            (currentAgentId() ? null : agents.read().agentsError) ?? (plan() ? planFailure() : null)
          }
          replaceExisting={read("replaceExisting")}
          selectedByProvider={read("selectedByProvider")}
          applyingProviderId={presentation().importing() ?? read("applyingProviderId")}
          pendingProviderId={
            read("pendingImport")?.agentId === currentAgentId()
              ? state.pendingImport!.providerId
              : null
          }
          lastResults={read("lastResults")}
          onSelectAgent={destination.select}
          onReplaceExisting={(enabled) => {
            state.replaceExisting = enabled;
            resetMutationState();
            syncPlan();
          }}
          onRefresh={() => void refresh()}
          onToggleCollection={toggleCollection}
          onRequestImport={requestImport}
          onConfirmImport={() => void importMemory()}
          onCancelImport={() => {
            if (state.applyingProviderId === null) {
              state.pendingImport = null;
              publish();
            }
          }}
        />
      </SettingsWorkspace>
    </openclaw-memory-import-page>
  );
}
