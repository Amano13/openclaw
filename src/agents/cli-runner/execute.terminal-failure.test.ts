import { afterEach, expect, it, vi } from "vitest";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import { executePreparedCliRun } from "./execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";

afterEach(() => {
  supervisorSpawnMock.mockReset();
});

const prefixedError = 'API Error: 429 {"type":"error","message":"Request failed"}';

it.each([
  ...(["exit", "structured output"] as const).flatMap((mode) => [
    {
      mode,
      errorText: 'API Error: 429 {"error":{"message":"Request failed"}}',
      limited: true,
    },
    {
      mode,
      errorText: "Rate limit reached. Please try again in 2s.",
      limited: true,
      resetAfterMs: 2_000,
    },
    {
      mode,
      errorText: "Failed to load rate limit configuration. Please try again in 2s.",
      limited: false,
    },
  ]),
  {
    mode: "JSON stdout prefix" as const,
    errorText: prefixedError,
    stdout: prefixedError,
    diagnostic: "",
    limited: true,
  },
  {
    mode: "JSON empty result" as const,
    stdout: JSON.stringify({ type: "result", is_error: true }),
    errorText: "429 Too Many Requests",
    limited: true,
  },
  {
    mode: "mixed output" as const,
    errorText: 'API Error: 429 {"error":{"message":"Request failed"}}',
    limited: true,
  },
  {
    mode: "mixed zero" as const,
    errorText: "429 Too Many Requests",
    exitCode: 0,
    limited: true,
  },
  {
    mode: "mixed zero JSON" as const,
    errorText: "429 Too Many Requests",
    diagnostic: JSON.stringify({ status: 429, message: "429 Too Many Requests" }),
    exitCode: 0,
    limited: true,
  },
  {
    mode: "structured output" as const,
    errorText: "Request failed",
    status: 429,
    limited: true,
  },
  {
    mode: "nested output" as const,
    errorText: "429 Too Many Requests",
    limited: true,
  },
  {
    mode: "structured exit" as const,
    errorText: "Rate limit reached. Please try again in 2s.",
    status: 429,
    resetAfterMs: 2_000,
    limited: true,
  },
  {
    mode: "structured exit" as const,
    errorText: "Failed to load rate limit configuration. Please try again in 2s.",
    limited: false,
  },
])(
  "only activates a manual backup for a rate limit on $mode: $errorText",
  async ({ mode, errorText, limited, ...reset }) => {
    const resetAfterMs = "resetAfterMs" in reset ? reset.resetAfterMs : undefined;
    const now = 1_700_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const context = buildPreparedCliRunContext({
      model: "picked",
      backend: {
        output: "stdout" in reset ? "json" : "jsonl",
        systemPromptFileArg: undefined,
      },
    });
    context.backendResolved.bundleMcp = false;
    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        ...createSuccessfulProcessExit(),
        exitCode:
          ("exitCode" in reset ? reset.exitCode : undefined) ??
          (mode === "structured output" ? 0 : 1),
        stderr:
          mode === "structured output" || mode === "structured exit"
            ? ""
            : (("diagnostic" in reset ? reset.diagnostic : undefined) ?? errorText),
        stdout:
          ("stdout" in reset ? reset.stdout : undefined) ??
          (mode === "exit"
            ? ""
            : JSON.stringify({
                type: "result",
                is_error: true,
                ...("status" in reset ? { status: reset.status } : {}),
                ...(mode === "nested output"
                  ? { error: { message: "Request failed" } }
                  : { errors: [mode.startsWith("mixed") ? "Request failed" : errorText] }),
              }) + "\n"),
      }),
    );
    let failure: unknown;
    const attempted: string[] = [];
    try {
      const result = runWithModelFallback({
        cfg: undefined,
        provider: "claude-cli",
        model: "picked",
        manifestPlugins: [],
        skipAuthProfileRuntime: true,
        modelFallbackAvailability: { kind: "rate_limit_only", models: ["anthropic/backup"] },
        run: async (_provider, model) => {
          attempted.push(model);
          if (model === "backup") {
            return { text: "Backup response" };
          }
          try {
            return await wrapPreparedCliRunWithTestAdmission(executePreparedCliRun)(context);
          } catch (error) {
            failure = error;
            throw error;
          }
        },
      });
      if (limited) {
        await expect(result).resolves.toMatchObject({
          model: "backup",
          result: { text: "Backup response" },
        });
        expect(attempted).toEqual(["picked", "backup"]);
        expect(failure).toMatchObject({
          reason: "rate_limit",
          status: 429,
          rawError: errorText,
          rateLimitResetAt: resetAfterMs === undefined ? undefined : now + resetAfterMs,
        });
      } else {
        await expect(result).rejects.toThrow(errorText);
        expect(attempted).toEqual(["picked"]);
        expect(failure).toMatchObject({
          reason: "unknown",
          code: undefined,
          status: undefined,
          rateLimitResetAt: undefined,
        });
      }
    } finally {
      clock.mockRestore();
    }
  },
);

it("records a CLI terminal stop before backend error classification can replace it", async () => {
  const context = buildPreparedCliRunContext({
    provider: "claude-cli",
    runId: "terminal-classification",
    backend: {
      command: "agent-cli",
      args: [],
      output: "jsonl",
      input: "stdin",
      systemPromptFileArg: undefined,
    },
  });
  context.backendResolved.bundleMcp = false;
  const classifyErrorCode = vi.fn(() => {
    throw new Error("terminal stops must bypass backend error classification");
  });
  context.backendResolved.classifyErrorCode = classifyErrorCode;
  supervisorSpawnMock.mockResolvedValueOnce(
    createManagedRun({
      ...createSuccessfulProcessExit(),
      exitCode: 1,
      stdout:
        JSON.stringify({
          type: "result",
          subtype: "error_max_turns",
          session_id: "terminal-session",
          terminal_reason: "max_turns",
          errors: ["Reached maximum number of turns (1)"],
        }) + "\n",
    }),
  );

  await expect(
    wrapPreparedCliRunWithTestAdmission(executePreparedCliRun)(context),
  ).rejects.toMatchObject({ code: "cli_max_turns", reason: "unknown" });
  expect(classifyErrorCode).not.toHaveBeenCalled();
});
