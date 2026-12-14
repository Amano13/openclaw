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

it.each(["exit", "structured output"] as const)(
  "activates a manual backup from CLI retry evidence on %s",
  async (mode) => {
    const now = 1_700_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const errorText = "Rate limit reached. Please try again in 2s.";
    const context = buildPreparedCliRunContext({
      model: "picked",
      backend: { systemPromptFileArg: undefined },
    });
    context.backendResolved.bundleMcp = false;
    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        ...createSuccessfulProcessExit(),
        exitCode: mode === "exit" ? 1 : 0,
        stderr: mode === "exit" ? errorText : "",
        stdout:
          mode === "exit"
            ? ""
            : JSON.stringify({ type: "result", is_error: true, errors: [errorText] }) + "\n",
      }),
    );
    let failure: unknown;
    const attempted: string[] = [];
    try {
      const result = await runWithModelFallback({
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
      expect(result).toMatchObject({ model: "backup", result: { text: "Backup response" } });
      expect(attempted).toEqual(["picked", "backup"]);
      expect(failure).toMatchObject({
        reason: "rate_limit",
        status: 429,
        statusInferred: true,
        rawError: errorText,
        rateLimitResetAt: now + 2_000,
      });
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
