import { isAbortError } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { ResolvedCliBackend } from "../cli-backends.js";
import type { CliOutput } from "../cli-output-contracts.js";
import { collectRawCliErrorText } from "../cli-output-records.js";
import { extractCliError } from "../cli-output.js";
import {
  coerceToFailoverError,
  describeFailoverError,
  FailoverError,
  isFailoverError,
  resolveFailoverStatus,
} from "../failover-error.js";
import type { PreparedCliRunContext } from "./types.js";

type CliResumeAttempt = {
  resumeAtArg?: string;
  resumeCheckpointId?: string;
};

type CliExitFailoverErrorParams = {
  context: Pick<FailoverError, "provider" | "model" | "sessionId" | "lane">;
  candidates: readonly string[];
  output?: Pick<CliOutput, "errorText" | "errorRecord">;
  retryEmptyFailure: boolean;
  resumeAtArg?: string;
  resumeCheckpointId?: string;
  classifyErrorCode?: ResolvedCliBackend["classifyErrorCode"];
};

export function createCliFailoverError(
  message: string,
  reason: FailoverError["reason"],
  context: Pick<FailoverError, "provider" | "model" | "sessionId" | "lane">,
  options?: Pick<FailoverError, "cause" | "cliTimeout" | "code" | "timeout">,
): FailoverError {
  return new FailoverError(message, {
    reason,
    ...context,
    status: resolveFailoverStatus(reason),
    ...options,
  });
}

export function resolveCliRunError(error: unknown, context: PreparedCliRunContext): unknown {
  const { params } = context;
  const failover = coerceToFailoverError(error, {
    provider: params.provider,
    model: context.modelId,
    sessionId: params.sessionId,
    lane: params.lane,
  });
  return failover ?? error;
}

const refusedStreamOutputs = new WeakMap<FailoverError, CliOutput>();

export function createCliStreamRefusalError(
  message: string,
  context: Pick<FailoverError, "provider" | "model" | "sessionId" | "lane">,
  output: CliOutput | null | undefined,
  options?: Pick<FailoverError, "code">,
): FailoverError {
  const error = createCliFailoverError(message, "format", context, options);
  if (output) {
    refusedStreamOutputs.set(error, output);
  }
  return error;
}

export function readCliStreamRefusalOutput(error: unknown): CliOutput | undefined {
  return error instanceof FailoverError ? refusedStreamOutputs.get(error) : undefined;
}

export function recordCliStreamRefusalToolEffects(
  error: unknown,
  effects: Pick<CliOutput, "toolSummary" | "acceptedSessionSpawns">,
): void {
  const output = readCliStreamRefusalOutput(error);
  if (output && error instanceof FailoverError) {
    refusedStreamOutputs.set(error, { ...output, ...effects });
  }
}

const reusedProcessAuthFailures = new WeakSet<FailoverError>();

export function markCliReusedProcessAuthFailure(error: FailoverError): void {
  reusedProcessAuthFailures.add(error);
}

export function isCliReusedProcessAuthFailure(error: unknown): error is FailoverError {
  return error instanceof FailoverError && reusedProcessAuthFailures.has(error);
}

export function resolveCliResumeAtError(
  error: unknown,
  resumeAt: CliResumeAttempt | undefined,
  context: CliExitFailoverErrorParams["context"],
): FailoverError | undefined {
  if (isFailoverError(error) || isAbortError(error)) {
    return undefined;
  }
  const message = formatErrorMessage(error).toLowerCase();
  const rejectedOption = Boolean(
    resumeAt?.resumeAtArg &&
    message.includes(resumeAt.resumeAtArg.toLowerCase()) &&
    /\b(?:unknown|unexpected|unrecognized)\b|\bnot\s+recognized\b/.test(message),
  );
  const rejectedCheckpoint = Boolean(
    resumeAt?.resumeCheckpointId &&
    message.includes(resumeAt.resumeCheckpointId.toLowerCase()) &&
    /\bno\s+message\s+found\s+with\s+message\.uuid\b/.test(message),
  );
  if (!rejectedOption && !rejectedCheckpoint) {
    return undefined;
  }
  return createCliFailoverError(
    "CLI backend cannot resume from the stored checkpoint.",
    "session_expired",
    context,
    { code: "cli_resume_at_unsupported", cause: error },
  );
}

export function createCliExitFailoverError(params: CliExitFailoverErrorParams): FailoverError {
  const candidates = params.candidates.map((candidate) => candidate.trim()).filter(Boolean);
  const decoded = candidates.map((raw) => ({ raw, error: extractCliError(raw) }));
  const structured = params.output?.errorText
    ? {
        message: params.output.errorText,
        record: params.output.errorRecord ?? { message: params.output.errorText },
      }
    : decoded.find((candidate) => candidate.error)?.error;
  const structuredError = structured?.message ?? null;
  const resumeAtError = resolveCliResumeAtError(
    structuredError || candidates[0] || "CLI failed.",
    { resumeAtArg: params.resumeAtArg, resumeCheckpointId: params.resumeCheckpointId },
    params.context,
  );
  if (resumeAtError) {
    return resumeAtError;
  }
  const rawStructuredError = structured
    ? collectRawCliErrorText(structured.record) || structured.message
    : null;
  const genericSummary =
    rawStructuredError !== null && /^request failed[.!]?$/i.test(rawStructuredError.trim());
  const classifyStructured = (error: NonNullable<ReturnType<typeof extractCliError>>) =>
    coerceToFailoverError(
      { ...error.record, message: collectRawCliErrorText(error.record) || error.message },
      params.context,
    );
  const structuredFailure = structured ? classifyStructured(structured) : null;
  const evidence = structured ? describeFailoverError(structured.record) : undefined;
  const metadataFailure =
    evidence && (evidence.status !== undefined || evidence.code || evidence.errorType)
      ? coerceToFailoverError(
          {
            status: evidence.status,
            code: evidence.code,
            errorType: evidence.errorType,
            provider: evidence.provider,
          },
          params.context,
        )
      : null;
  const diagnostics = decoded.filter((candidate) => params.output?.errorText || !candidate.error);
  const classified =
    (!genericSummary || metadataFailure ? structuredFailure : null) ??
    diagnostics
      .map((candidate) =>
        candidate.error
          ? classifyStructured(candidate.error)
          : coerceToFailoverError(candidate.raw, params.context),
      )
      .find((error) => error !== null) ??
    structuredFailure;
  const message = structuredError || classified?.message || candidates[0] || "CLI failed.";
  const reason = classified?.reason ?? "unknown";
  const code =
    reason === "context_overflow"
      ? "cli_context_overflow"
      : !structured && candidates.length === 0 && params.retryEmptyFailure
        ? "cli_unknown_empty_failure"
        : params.classifyErrorCode?.(message);
  return new FailoverError(message, {
    ...(classified ? describeFailoverError(classified) : undefined),
    ...params.context,
    reason,
    code: code ?? classified?.code,
    rawError: classified?.rawError ?? rawStructuredError ?? undefined,
  });
}
