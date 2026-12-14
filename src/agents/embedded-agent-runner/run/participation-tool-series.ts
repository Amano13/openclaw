import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolvePluginCodeModeExecutor } from "../../../plugins/code-mode-executor.js";
import { isCodeModeEngagedForModel, resolveCodeModeConfig } from "../../code-mode-runtime.js";
import type { ParticipationCeiling } from "../../participation-ceiling.js";
import { resolveSessionToolPolicyDigest } from "../session-tool-checkpoint.js";

type ParticipationCodeModeAttempt = {
  config?: OpenClawConfig;
  provider: string;
  modelId: string;
  model?: { compat?: unknown };
  codeModeOverride?: boolean | "auto";
  toolBindings?: Readonly<Record<string, unknown>>;
};

export type ParticipantCodeModeBlocker =
  | { reason: "node_executor" }
  | { reason: "quickjs_unavailable"; detail: string };

export function participantCodeModeBlocker(
  config: OpenClawConfig | undefined,
  agentId: string,
  model?: { provider: string; modelId: string },
): ParticipantCodeModeBlocker | undefined {
  const { executor } = resolveCodeModeConfig(config, agentId, model);
  if (executor !== "quickjs") {
    return { reason: "node_executor" };
  }
  try {
    resolvePluginCodeModeExecutor(executor, config);
    return undefined;
  } catch (error) {
    return {
      reason: "quickjs_unavailable",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export function participationDisablesCodeMode(
  attempt: ParticipationCodeModeAttempt & { participationCeiling?: ParticipationCeiling },
  agentId: string,
): boolean {
  if (!attempt.participationCeiling) {
    return false;
  }
  return (
    participantCodeModeBlocker(attempt.config, agentId, {
      provider: attempt.provider,
      modelId: attempt.modelId,
    }) !== undefined
  );
}

export function selectSessionToolPolicyDigest(
  attempt: ParticipationCodeModeAttempt,
  agentId: string,
  participationCeiling: ParticipationCeiling | undefined,
  hasPin: (toolPolicy: string) => boolean,
): string {
  const shared = resolveSessionToolPolicyDigest(attempt.config, agentId, attempt.toolBindings);
  if (!participationCeiling) {
    return shared;
  }
  const codeMode = resolveCodeModeConfig(attempt.config, agentId, {
    provider: attempt.provider,
    modelId: attempt.modelId,
  });
  const ownerOnlyCodeMode =
    isCodeModeEngagedForModel(
      { enabled: attempt.codeModeOverride ?? codeMode.enabled },
      attempt.model,
    ) && participationDisablesCodeMode({ ...attempt, participationCeiling }, agentId);
  return !ownerOnlyCodeMode && hasPin(shared)
    ? shared
    : resolveSessionToolPolicyDigest(
        attempt.config,
        agentId,
        attempt.toolBindings,
        participationCeiling,
      );
}
