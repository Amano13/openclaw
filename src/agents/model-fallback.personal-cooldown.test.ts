import crypto from "node:crypto";
import { vi, describe, expect, it } from "vitest";
import { buildKnownAgentRunFailureReplyPayload } from "../auto-reply/reply/agent-runner-failure-reply.js";
import * as sessionAccessor from "../config/sessions/session-accessor.js";
import {
  loadExactSessionEntryFromStoreReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import {
  connectUserModelAccount,
  updateUserModelAuthProfile,
} from "../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as authRuntime from "./auth-profiles.runtime.js";
import { ensureAuthProfileStore } from "./auth-profiles/store-runtime.js";
import { createCliExitFailoverError } from "./cli-runner/exit-error.js";
import { createEmbeddedRunFailoverRetryController } from "./embedded-agent-runner/run/failover-retry-controller.js";
import { handleEmbeddedPromptFailure } from "./embedded-agent-runner/run/prompt-failure.js";
import { FailoverError } from "./failover-error.js";
import { AgentHarnessPreflightError } from "./harness/errors.js";
import { isFallbackSummaryError, type ModelFallbackRunFn } from "./model-fallback-attempt.js";
import { prepareCooldownProbeAttempt } from "./model-fallback-cooldown.js";
import { runWithModelFallback } from "./model-fallback-runner.js";
import {
  modelFallbackOverrideFromAvailability,
  resolveModelFallbackAvailability,
} from "./model-selection-config.js";
import * as sessionSuspension from "./session-suspension.js";
import { makeEmbeddedRunnerAttempt } from "./test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { createModelFallbackConfig } from "./test-helpers/model-fallback-config-fixture.js";

function prepareRateLimitedProbe(provider: string, model: string, agentDir: string) {
  return prepareCooldownProbeAttempt({
    candidate: { provider, model, routeOrigin: "requested", routeResolution: "resolved" },
    isPrimary: true,
    requestedModel: true,
    hasFallbackCandidates: false,
    hasRemainingCandidate: false,
    isAgentHarnessPreflightFailure: false,
    authRuntime: {
      ...authRuntime,
      isProfileInCooldown: () => true,
      resolveProfilesUnavailableReason: () => "rate_limit",
    },
    authStore: { version: 1, profiles: {} },
    candidateAuthProfileIds: ["primary"],
    transientProbeAlreadyUsed: false,
    agentDir,
    pushSkippedAttempt: () => {},
    observeCandidateDecision: async () => {},
    onTerminalSessionSuspension: () => {},
  });
}

it.each([
  ["manual", "quota_exhausted", "openai/picked", []],
  ["default", "circuit_open", "anthropic/backup", []],
  ["billing-held", "circuit_open", "openai/picked", []],
  ["no-backup", "circuit_open", "openai/picked", []],
  ["backup-only", "circuit_open", "google/last", ["openai/picked", "anthropic/backup"]],
] as const)(
  "persists final suspension for %s without changing the selection",
  async (mode, reason, failedModel, dispatched) => {
    await withOpenClawTestState({ label: `suspension-${mode}` }, async (state) => {
      const manual = mode !== "default";
      const until = Date.now() + 15 * 60_000;
      const storePath = state.statePath("sessions.json");
      const cfg = {
        ...createModelFallbackConfig(
          manual ? "openai/ordinary" : "openai/picked",
          mode === "no-backup"
            ? ["openai/picked"]
            : mode === "backup-only"
              ? ["anthropic/backup", "google/last"]
              : ["anthropic/backup"],
        ),
        session: { store: storePath },
        plugins: { enabled: false },
      };
      const scope = { agentId: "main", storePath, sessionKey: `agent:main:suspension-${mode}` };
      const sessionId = `suspension-${mode}`;
      const selected = manual
        ? {
            providerOverride: "openai",
            modelOverride: "picked",
            modelOverrideSource: "user" as const,
          }
        : {};
      await upsertSessionEntryCore(scope, { sessionId, updatedAt: Date.now(), ...selected });
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "openai:default": { type: "api_key", provider: "openai", key: "fixture-a-key" },
          "anthropic:default": { type: "api_key", provider: "anthropic", key: "fixture-b-key" },
          "google:default": { type: "api_key", provider: "google", key: "fixture-c-key" },
        },
        usageStats: {
          "google:default": { disabledUntil: until, disabledReason: "billing" },
          "openai:default":
            mode === "backup-only"
              ? {}
              : mode === "billing-held"
                ? { disabledUntil: until, disabledReason: "billing" }
                : { cooldownUntil: until, cooldownReason: "rate_limit", cooldownModel: "picked" },
          "anthropic:default":
            mode === "backup-only"
              ? { cooldownUntil: until, cooldownReason: "rate_limit", cooldownModel: "backup" }
              : { disabledUntil: until, disabledReason: "billing" },
        },
      });
      const agentDir = state.agentDir();
      let releaseProbe: (() => void) | undefined;
      if (mode === "billing-held" || mode === "no-backup") {
        const prepared = await prepareCooldownProbeAttempt({
          candidate: {
            provider: "openai",
            model: "picked",
            routeOrigin: "requested",
            routeResolution: "raw",
          },
          isPrimary: true,
          requestedModel: true,
          hasFallbackCandidates: false,
          hasRemainingCandidate: false,
          isAgentHarnessPreflightFailure: false,
          authRuntime,
          authStore: ensureAuthProfileStore(agentDir),
          candidateAuthProfileIds: ["openai:default"],
          transientProbeAlreadyUsed: false,
          agentDir,
          pushSkippedAttempt: () => {},
          observeCandidateDecision: async () => {},
          onTerminalSessionSuspension: () => {},
        });
        releaseProbe = prepared.runOptions?.releaseUnstartedProbe;
        expect(releaseProbe).toBeTypeOf("function");
      }
      const availability = resolveModelFallbackAvailability({
        cfg,
        agentId: "main",
        sessionKey: scope.sessionKey,
        selectedModel: { provider: "openai", model: "picked" },
        hasSessionModelOverride: manual,
        modelOverrideSource: manual ? "user" : undefined,
      });
      const run = vi.fn(async (provider: string, model: string) => {
        if (mode === "backup-only" && provider === "anthropic") {
          sessionSuspension.captureSessionSuspension()({
            cfg,
            agentId: "main",
            sessionId,
            reason: "quota_exhausted",
            failedProvider: provider,
            failedModel: model,
          });
        }
        throw Object.assign(new Error("Rate limit reached"), { status: 429 });
      });
      try {
        const result = runWithModelFallback({
          cfg,
          agentId: "main",
          agentDir,
          sessionId,
          sessionKey: scope.sessionKey,
          provider: "openai",
          model: "picked",
          manifestPlugins: [],
          modelFallbackAvailability: availability,
          fallbacksOverride: modelFallbackOverrideFromAvailability(availability),
          run,
        });
        await expect(result).rejects.toThrow();
      } finally {
        await sessionSuspension.suspendSession({
          cfg: undefined,
          sessionId: "queue-barrier",
          reason: "manual",
          failedProvider: "openai",
          failedModel: "barrier",
        });
        releaseProbe?.();
      }
      const entry = loadExactSessionEntryFromStoreReadOnly(scope)?.entry;
      expect(entry).toMatchObject({ sessionId });
      expect([entry?.providerOverride, entry?.modelOverride, entry?.modelOverrideSource]).toEqual(
        manual ? ["openai", "picked", "user"] : [undefined, undefined, undefined],
      );
      const final = entry?.quotaSuspension;
      expect(final && [final.reason, `${final.failedProvider}/${final.failedModel}`]).toEqual([
        reason,
        failedModel,
      ]);
      expect(run.mock.calls.map(([provider, model]) => `${provider}/${model}`)).toEqual(dispatched);
    });
  },
);

it.each(["exhausted", "recovered", "billing", "cli-exhausted", "cli-recovered"] as const)(
  "settles only the retained manual suspension after profile rotation: %s",
  async (outcome) => {
    const recovered = outcome.endsWith("recovered");
    const cli = outcome.startsWith("cli-");
    await withOpenClawTestState({ label: `manual-prompt-${outcome}` }, async (state) => {
      const sessionId = `manual-prompt-${outcome}`;
      const scope = {
        agentId: "main",
        sessionKey: `agent:main:${sessionId}`,
        storePath: state.statePath("sessions.json"),
      };
      const cfg = {
        ...createModelFallbackConfig("openai/ordinary", ["anthropic/backup"]),
        session: { store: scope.storePath },
        plugins: { enabled: false },
      };
      await sessionAccessor.upsertSessionEntryCore(scope, {
        sessionId,
        updatedAt: Date.now(),
        providerOverride: "openai",
        modelOverride: "picked",
        modelOverrideSource: "user",
      });
      await state.writeAuthProfiles({
        version: 1,
        profiles: Object.fromEntries(
          ["openai", "anthropic"].flatMap((provider) =>
            ["first", "second"].map((id) => [
              `${provider}:${id}`,
              { type: "api_key", provider, key: "fixture-key" },
            ]),
          ),
        ),
      });
      const persisted: string[][] = [];
      const write = sessionAccessor.patchSessionEntryCore;
      const observer = vi
        .spyOn(sessionAccessor, "patchSessionEntryCore")
        .mockImplementation(async (...args) => {
          const result = await write(...args);
          const saved =
            sessionAccessor.loadExactSessionEntryFromStoreReadOnly(scope)?.entry.quotaSuspension;
          if (saved) {
            persisted.push([saved.reason, saved.failedProvider, saved.failedModel]);
          }
          return result;
        });
      const dispatched: string[] = [];
      const marks: Promise<void>[] = [];
      try {
        const result = runWithModelFallback({
          cfg,
          agentId: "main",
          agentDir: state.agentDir(),
          sessionId,
          sessionKey: scope.sessionKey,
          provider: "openai",
          model: "picked",
          manifestPlugins: [],
          modelFallbackAvailability: { kind: "rate_limit_only", models: ["anthropic/backup"] },
          run: async (provider, model) => {
            dispatched.push(`${provider}/${model}`);
            if (cli && model === "picked") {
              throw createCliExitFailoverError({
                context: { provider, model, sessionId },
                candidates: ["429 Too Many Requests"],
                retryEmptyFailure: false,
              });
            }
            const store = ensureAuthProfileStore(state.agentDir());
            const runInput = {
              runParams: {
                config: cfg,
                sessionId,
                sessionFile: state.statePath(`${sessionId}.jsonl`),
                workspaceDir: state.agentDir(),
                prompt: "Respond",
                timeoutMs: 60_000,
                runId: sessionId,
              },
              globalLane: "test",
              agentDir: state.agentDir(),
              startedAtMs: Date.now(),
              fallbackConfigured: model === "backup",
              suspendForFailure: sessionSuspension.captureSessionSuspension(),
            };
            let second = false;
            const controller = createEmbeddedRunFailoverRetryController({
              runInput,
              getSessionId: () => sessionId,
              preparedRuntime: {
                provider,
                modelId: model,
                profileFailureStore: store,
                getApiKeyInfo: () => null,
                snapshot: () => ({
                  lastProfileId: `${provider}:${second ? "second" : "first"}`,
                  pluginHarnessOwnsTransport: false,
                  agentHarness: { id: "openclaw" },
                }),
                advanceAttemptAuthProfile: async () => {
                  if (second || (model === "picked" ? outcome !== "billing" : !recovered)) {
                    return false;
                  }
                  second = true;
                  return true;
                },
              },
            });
            const params: Parameters<typeof handleEmbeddedPromptFailure>[0] = {
              runInput,
              normalizedAttempt: {
                attempt: makeEmbeddedRunnerAttempt({ sessionIdUsed: sessionId }),
                activeErrorContext: { provider, model },
                sessionIdUsed: sessionId,
                resolveReplayInvalidForAttempt: () => false,
                setTerminalLifecycleMeta: () => {},
              },
              terminal: {
                promptError: new Error("rate limit exceeded"),
                promptErrorSource: "prompt",
                aborted: false,
                externalAbort: false,
                timedOutByRunBudget: false,
              },
              preparedRuntime: {
                provider,
                modelId: model,
                attemptAuthProfileStore: store,
                maybeRefreshRuntimeAuthForAuthError: async () => false,
                attemptedThinking: new Set(),
              },
              runtime: {
                lastProfileId: `${provider}:first`,
                thinkLevel: "low",
                pluginHarnessOwnsTransport: false,
              },
              suspensionSessionId: sessionId,
              runtimeAuthRetry: false,
              buildErrorAgentMeta: () => ({ sessionId, provider, model }),
              failover: {
                ...controller,
                maybeMarkAuthProfileFailure: (failure) => {
                  const mark = controller.maybeMarkAuthProfileFailure(failure);
                  marks.push(mark);
                  return mark;
                },
              },
              getThinkLevel: () => "low",
              traceAttempts: [],
              previousRetryFailoverReason: null,
            };
            const retry = await handleEmbeddedPromptFailure(params);
            expect(retry.action).toBe("retry");
            await Promise.all(marks);
            if (recovered) {
              return "Recovered answer";
            }
            params.runtime.lastProfileId = `${provider}:second`;
            params.terminal.promptError = new Error("Insufficient credits. Please top up.");
            await handleEmbeddedPromptFailure(params);
            throw new Error("billing must stop the model run");
          },
        });
        if (recovered) {
          await expect(result).resolves.toMatchObject({
            model: "backup",
            result: "Recovered answer",
          });
        } else {
          await expect(result).rejects.toThrow(
            outcome === "billing" ? "Insufficient credits" : "rate limit",
          );
        }
      } finally {
        await Promise.all(marks);
        await sessionSuspension.suspendSession({
          cfg: undefined,
          sessionId: "queue-barrier",
          reason: "manual",
          failedProvider: "fixture",
          failedModel: "barrier",
        });
        observer.mockRestore();
      }
      const expected = recovered
        ? []
        : cli
          ? [["circuit_open", "anthropic", "backup"]]
          : [[outcome === "billing" ? "manual" : "quota_exhausted", "openai", "picked"]];
      expect(persisted).toEqual(expected);
      const entry = sessionAccessor.loadExactSessionEntryFromStoreReadOnly(scope)?.entry;
      expect(entry).toMatchObject({
        providerOverride: "openai",
        modelOverride: "picked",
        modelOverrideSource: "user",
      });
      const saved = entry?.quotaSuspension;
      expect(saved && [saved.reason, saved.failedProvider, saved.failedModel]).toEqual(
        expected.at(-1),
      );
      expect(dispatched).toEqual(
        outcome === "billing" ? ["openai/picked"] : ["openai/picked", "anthropic/backup"],
      );
    });
  },
);

describe("personal account fallback cooldown summaries", () => {
  it.each([
    { next: "subscription reset", mixed: false },
    { next: "local timeout", mixed: true },
  ])(
    "attributes only a provider reset when the only model is skipped ($next)",
    async ({ mixed }) => {
      await withOpenClawTestState({ layout: "home", prefix: "skipped-quota-" }, async (state) => {
        const model = "gpt-5.5";
        const now = Date.now();
        const resetAt = now + 5 * 86_400_000;
        const credential = {
          type: "oauth",
          provider: "openai",
          access: "fixture",
          refresh: "fixture",
          expires: resetAt,
        };
        const quota = {
          blockedReason: "subscription_limit",
          blockedSource: "wham",
          blockedScope: "model",
          blockedModel: model,
          blockedUntil: resetAt,
          lastProbeAt: now,
        };
        const usageStats = mixed
          ? {
              "openai:a": quota,
              "openai:b": quota,
              "openai:c": { cooldownReason: "timeout", cooldownUntil: now + 300_000 },
            }
          : { "openai:a": quota };
        await state.writeAuthProfiles({
          version: 1,
          profiles: Object.fromEntries(Object.keys(usageStats).map((id) => [id, credential])),
          usageStats,
        });
        const agentDir = state.agentDir();
        await prepareRateLimitedProbe("openai", model, agentDir);
        const run = vi.fn(async () => "unexpected inference");
        await expect(
          runWithModelFallback({
            cfg: { plugins: { enabled: false } },
            provider: "openai",
            model,
            fallbacksOverride: [],
            agentDir,
            manifestPlugins: [],
            run,
          }),
        ).rejects.toMatchObject({
          reason: "rate_limit",
          rateLimitResetAt: mixed ? undefined : resetAt,
        });
        expect(run).not.toHaveBeenCalled();
      });
    },
  );

  it.each([
    ["fresh", false, 10],
    ["skipped", false, 10],
    ["fresh", true, 10],
    ["skipped", true, 10],
    ["skipped", true, 90],
  ] as const)(
    "reports only route-eligible accounts on a %s failure (bound to B: %s, A resets in %i minutes)",
    async (stage, bound, minutesA) => {
      await withOpenClawTestState(
        { layout: "home", prefix: "skipped-accounts-" },
        async (state) => {
          const model = "claude-sonnet-4-6";
          const now = Date.now();
          const key = { type: "api_key", provider: "anthropic", key: "synthetic-key" };
          const limited = (at: number) => ({
            cooldownUntil: at,
            cooldownReason: "rate_limit",
            cooldownModel: model,
            rateLimitReset: { at, model },
          });
          const first = now + minutesA * 60_000;
          const last = now + 3_600_000;
          const profiles = { "anthropic:a": key, "anthropic:b": key };
          const usageStats = { "anthropic:a": limited(first), "anthropic:b": limited(last) };
          await state.writeAuthProfiles({
            version: 1,
            profiles,
            usageStats: stage === "skipped" ? usageStats : {},
          });
          const agentDir = state.agentDir();
          await prepareRateLimitedProbe("anthropic", model, agentDir);
          const err = await runWithModelFallback({
            cfg: {
              plugins: { enabled: false },
              ...(bound && {
                models: {
                  providers: {
                    anthropic: {
                      baseUrl: "https://api.anthropic.com",
                      apiKey: "anthropic:b",
                      models: [],
                    },
                  },
                },
              }),
            },
            provider: "anthropic",
            model,
            fallbacksOverride: [],
            agentDir,
            manifestPlugins: [],
            run: async () => {
              expect(stage).toBe("fresh");
              await state.writeAuthProfiles({ version: 1, profiles, usageStats });
              throw new FailoverError("429 rate limit", {
                reason: "rate_limit",
                provider: "anthropic",
                model,
                profileId: "anthropic:b",
                rateLimitResetAt: last,
              });
            },
          }).catch((error: unknown) => error);
          expect(err).toMatchObject({ reason: "rate_limit", rateLimitResetAt: last });
          const text = buildKnownAgentRunFailureReplyPayload({
            err,
            sessionCtx: { ChatType: "group" },
            resolvedVerboseLevel: undefined,
          })?.text;
          if (bound) {
            expect(text).toMatch(/retry in (?:60 minutes|1 hour)/);
            expect(text).not.toContain("account 1");
            return;
          }
          expect(text).toMatch(
            /^⚠️ Retry with account 1 in 10 minutes .*Account 2 resets in (?:60 minutes|1 hour)/,
          );
          expect(text).toContain("choose another model or set up fallbacks in Settings");
          expect(text).not.toContain("anthropic:a");
        },
      );
    },
  );

  it("refreshes selected cooldown with authored order", async () => {
    await withOpenClawTestState(
      { layout: "home", prefix: "fallback-personal-expiry-" },
      async (state) => {
        const person = ensureProfileForEmail("alice@example.test");
        const { authProfileId } = connectUserModelAccount({
          ownerProfileId: person.id,
          credential: { type: "api_key", provider: "personal-provider", key: "synthetic-key" },
          assertCurrent() {},
        });
        const expiry = Date.now() + 120_000;
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            "personal-provider:shared": {
              type: "api_key",
              provider: "personal-provider",
              key: "synthetic-shared-key",
            },
          },
          usageStats: {
            "personal-provider:shared": {
              cooldownUntil: expiry + 600_000,
              cooldownReason: "rate_limit",
            },
          },
        });
        const attempted: string[] = [];
        let failure: unknown;
        try {
          await runWithModelFallback({
            cfg: {
              plugins: { enabled: false },
              auth: { order: { "personal-provider": ["personal-provider:shared"] } },
            },
            agentDir: state.agentDir(),
            provider: "personal-provider",
            model: "test-model",
            fallbacksOverride: ["backup-provider/test-model"],
            userLockedAuthProfileId: authProfileId,
            manifestPlugins: [],
            run: async (provider) => {
              attempted.push(provider);
              if (provider === "personal-provider") {
                updateUserModelAuthProfile(authProfileId, (account) => {
                  account.usageStats = {
                    cooldownUntil: expiry,
                    cooldownReason: "rate_limit",
                    cooldownModel: "test-model",
                  };
                  return true;
                });
              }
              throw Object.assign(new Error("synthetic rate limit"), { status: 429 });
            },
          });
        } catch (error) {
          failure = error;
        }
        expect(attempted).toEqual(["personal-provider", "backup-provider"]);
        expect(isFallbackSummaryError(failure)).toBe(true);
        if (!isFallbackSummaryError(failure)) {
          throw failure;
        }
        expect(failure.soonestCooldownExpiry).toBe(expiry);
        expect(ensureAuthProfileStore(state.agentDir()).profiles).not.toHaveProperty(authProfileId);
      },
    );
  });
});

describe("fallback probe and deferred suspension guards", () => {
  const withCooldownedProbe = async <T>(
    label: string,
    run: ModelFallbackRunFn<T>,
    verify: (invoke: () => ReturnType<typeof runWithModelFallback>) => Promise<void>,
  ) => {
    await withOpenClawTestState({ label }, async (state) => {
      const profileId = `openai:${label}`;
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          [profileId]: { type: "api_key", provider: "openai", key: "synthetic-openai-key" },
        },
        usageStats: {
          [profileId]: {
            cooldownUntil: Date.now() + 120_000,
            cooldownReason: "rate_limit",
            cooldownModel: "gpt-4.1-mini",
          },
        },
      });
      await verify(() =>
        runWithModelFallback({
          cfg: {
            plugins: { enabled: false },
            auth: { order: { openai: [profileId] } },
            agents: { defaults: { model: { primary: "openai/gpt-4.1-mini", fallbacks: [] } } },
          },
          agentDir: state.agentDir(),
          provider: "openai",
          model: "gpt-4.1-mini",
          fallbacksOverride: [],
          manifestPlugins: [],
          skipAuthProfileRuntime: false,
          run,
        }),
      );
    });
  };

  const deferred = {
    cfg: {},
    sessionId: "test-session",
    reason: "quota_exhausted" as const,
    failedProvider: "openai",
    failedModel: "gpt-4.1-mini",
  };
  const defaults = {
    cfg: {
      plugins: { enabled: false },
      agents: {
        defaults: {
          model: { primary: "openai/gpt-4.1-mini", fallbacks: ["anthropic/claude-haiku-3-5"] },
        },
      },
    },
    provider: "openai",
    model: "gpt-4.1-mini",
    manifestPlugins: [],
    skipAuthProfileRuntime: true,
  };
  const runProbe = (
    params: Omit<Parameters<typeof runWithModelFallback>[0], "provider" | "model" | "cfg"> &
      Partial<Pick<Parameters<typeof runWithModelFallback>[0], "cfg">>,
  ) => runWithModelFallback({ ...defaults, ...params });
  async function withSuspension(action: (suspend: ReturnType<typeof vi.spyOn>) => Promise<void>) {
    using suspend = vi.spyOn(sessionSuspension, "suspendSession").mockResolvedValue(undefined);
    using _ = vi
      .spyOn(sessionSuspension, "runWithDeferredSessionSuspension")
      .mockImplementation((run, onDeferred) => {
        onDeferred?.(deferred);
        return run();
      });
    await action(suspend);
  }
  it.each([0, 30_000])(
    "keeps the current recovery probe when an older reservation is released (%i ms apart)",
    async (elapsed) => {
      const now = 1_700_000_000_000;
      using clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const agentDir = `probe-${crypto.randomUUID()}`;
      const prepare = () => prepareRateLimitedProbe("openai", "gpt-4.1-mini", agentDir);
      const earlier = (await prepare()).runOptions?.releaseUnstartedProbe;
      expect(earlier).toBeTypeOf("function");
      if (elapsed === 0) {
        earlier?.();
      }

      clock.mockReturnValue(now + elapsed);
      const current = (await prepare()).runOptions?.releaseUnstartedProbe;
      expect(current).toBeTypeOf("function");
      earlier?.();
      await expect(prepare()).resolves.toMatchObject({ skipCandidate: true });

      current?.();
      await expect(prepare()).resolves.toMatchObject({ attemptedDuringCooldown: true });
    },
  );
  it("keeps the recovery probe charged when a returned result reports missing tool output", async () => {
    await withOpenClawTestState({ label: "probe-missing-tool-result" }, async (state) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: { primary: { type: "api_key", provider: "openai", key: "fixture-key" } },
        usageStats: {
          primary: { cooldownUntil: Date.now() + 60_000, cooldownReason: "overloaded" },
        },
      });
      const missing = { reason: "missing_tool_result" };
      const run = vi.fn(async () => missing);
      const candidate = {
        agentDir: state.agentDir(),
        skipAuthProfileRuntime: false,
        fallbacksOverride: [],
        run,
      };
      await expect(
        runProbe({ ...candidate, classifyResult: ({ result }) => ({ error: result }) }),
      ).rejects.toBe(missing);
      await expect(runProbe(candidate)).rejects.toMatchObject({ code: "MODEL_FALLBACK_SKIPPED" });
      expect(run).toHaveBeenCalledOnce();
    });
  });
  it("releases a probe reservation returned by harness preflight", async () => {
    const preflightError = new AgentHarnessPreflightError("local harness preflight failed");
    const run = vi
      .fn<ModelFallbackRunFn<string>>(async () => "primary recovered")
      .mockRejectedValueOnce(preflightError);
    await withCooldownedProbe("fallback-preflight-probe-failure", run, async (invoke) => {
      await expect(invoke()).rejects.toBe(preflightError);
      await expect(invoke()).resolves.toMatchObject({
        outcome: "completed",
        result: "primary recovered",
      });
      expect(run).toHaveBeenCalledTimes(2);
    });
  });
  it("retries after an execution owner releases its unstarted probe", async () => {
    const run = vi
      .fn<ModelFallbackRunFn<string>>(async () => "primary recovered")
      .mockImplementationOnce(async (_provider, _model, options) => {
        expect(options?.releaseUnstartedProbe).toBeTypeOf("function");
        options?.releaseUnstartedProbe?.();
        throw new Error("unstarted execution owner refusal");
      });
    await withCooldownedProbe("fallback-execution-owner-probe-refusal", run, async (invoke) => {
      await expect(invoke()).rejects.toThrow("unstarted execution owner refusal");
      await expect(invoke()).resolves.toMatchObject({
        outcome: "completed",
        result: "primary recovered",
      });
      expect(run).toHaveBeenCalledTimes(2);
    });
  });
  it("reserves a probe before another turn can pass the cooldown decision", async () => {
    const run = vi.fn<ModelFallbackRunFn<string>>(async () => "primary probe completed");
    await withCooldownedProbe("fallback-concurrent-probe-reservation", run, async (invoke) => {
      const outcomes = await Promise.allSettled([invoke(), invoke()]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      expect(run).toHaveBeenCalledOnce();
    });
  });
  it("keeps a cooldowned primary throttled after a provider failure", async () => {
    const run = vi.fn<ModelFallbackRunFn<string>>(async () => {
      throw new FailoverError("synthetic provider rate limit", {
        reason: "rate_limit",
        provider: "openai",
        model: "gpt-4.1-mini",
        status: 429,
      });
    });
    await withCooldownedProbe("fallback-provider-probe-failure", run, async (invoke) => {
      await expect(invoke()).rejects.toThrow("synthetic provider rate limit");
      expect(run).toHaveBeenCalledOnce();
      await expect(invoke()).rejects.toThrow(/cooldown/);
      expect(run).toHaveBeenCalledOnce();
    });
  });
  it.each(["caller abort", "terminal classified result"])(
    "settles deferred suspension for %s",
    async (mode) => {
      await withSuspension(async (suspend) => {
        const controller = new AbortController(),
          error =
            mode === "caller abort"
              ? Object.assign(new Error("client disconnected"), { name: "ClientDisconnectError" })
              : new AggregateError(
                  [
                    new FailoverError("recorded terminal stop", {
                      reason: "unknown",
                      code: "cli_max_turns",
                    }),
                  ],
                  "wrapper",
                );
        const run = vi.fn(async () => {
          if (mode === "caller abort") {
            controller.abort(error);
            throw error;
          }
          return "partial result";
        });
        await expect(
          runProbe({
            run,
            classifyResult: () => ({ error }),
            sessionId: "test-session",
            lane: "main",
            abortSignal: controller.signal,
          }),
        ).rejects.toBe(error);
        expect(run).toHaveBeenCalledOnce();
        if (mode === "terminal classified result") {
          expect(suspend).toHaveBeenCalledExactlyOnceWith(deferred);
        } else {
          expect(suspend).not.toHaveBeenCalled();
        }
      });
    },
  );
  it("restores deferred suspension when a later harness precheck fails", async () => {
    await withOpenClawTestState({ label: "fallback-precheck" }, async (state) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "openai:probe": { type: "api_key", provider: "openai", key: "fixture-openai-key" },
          "anthropic:probe": {
            type: "api_key",
            provider: "anthropic",
            key: "fixture-anthropic-key",
          },
        },
      });
      await withSuspension(async (suspend) => {
        const run = vi.fn().mockRejectedValueOnce(new Error("primary failed"));
        await expect(
          runProbe({
            cfg: {
              ...createModelFallbackConfig("openai/gpt-4.1-mini", ["anthropic/claude-haiku-3-5"]),
              plugins: { enabled: false },
            },
            agentDir: state.agentDir(),
            skipAuthProfileRuntime: false,
            run,
            sessionId: "test-session",
            resolveAgentHarnessRuntimeOverride: (provider) =>
              provider === "anthropic" ? "missing-strict-harness" : undefined,
            prepareAgentHarnessRuntime: () => undefined,
          }),
        ).rejects.toThrow('Requested agent harness "missing-strict-harness" is not registered.');
        expect(run).toHaveBeenCalledOnce();
        expect(suspend).toHaveBeenCalledWith(expect.objectContaining({ failedProvider: "openai" }));
      });
    });
  });
});
