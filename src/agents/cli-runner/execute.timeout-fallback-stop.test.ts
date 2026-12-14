import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { BLOCKED_TOOL_CALL_ABORT_FLOOR_MS as WORK_GRACE_MS } from "../../logging/diagnostic-run-activity.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { hasModelFallbackStop } from "../failover-error.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import { waitUntilAborted } from "./execute-plugin.test-support.js";
import { executePreparedCliRun } from "./execute.js";
import {
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";

const NO_OUTPUT_MS = 1_000;
const RUN_TIMEOUT_MS = 60_000;
const TOOL = {
  type: "assistant",
  message: {
    role: "assistant",
    content: [{ type: "tool_use", id: "tool", name: "Bash", input: { command: "sleep 2400" } }],
  },
};
const execute = wrapPreparedCliRunWithTestAdmission(executePreparedCliRun);

it.each([false, true])(
  "does not hand off manual quota after native tool activity: %s",
  async (startsTool) => {
    vi.useRealTimers();
    const availability = { kind: "rate_limit_only" as const, models: ["anthropic/backup"] };
    const context = buildPreparedCliRunContext({
      provider: "claude-cli",
      model: "picked",
      config: { plugins: { enabled: false } },
      workspaceDir: process.cwd(),
      timeoutMs: RUN_TIMEOUT_MS,
      backend: { command: process.execPath, sessionMode: "none", systemPromptFileArg: undefined },
    });
    context.params.modelFallbackAvailability = availability;
    context.backendResolved.bundleMcp = false;
    context.executionTarget = {
      kind: "plugin",
      async *execute() {
        if (startsTool) {
          yield TOOL;
          yield {
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tool", content: "Completed." }],
            },
          };
        }
        yield { type: "result", is_error: true, errors: ["429 Too Many Requests"] };
      },
    };
    const attempted: string[] = [];
    const result = runWithModelFallback({
      cfg: undefined,
      provider: "claude-cli",
      model: "picked",
      manifestPlugins: [],
      skipAuthProfileRuntime: true,
      modelFallbackAvailability: availability,
      run: async (_provider, model) => {
        attempted.push(model);
        return model === "backup" ? { text: "Backup answer" } : execute(context);
      },
    });
    if (startsTool) {
      await expect(result).rejects.toMatchObject({ reason: "rate_limit" });
      expect(attempted).toEqual(["picked"]);
    } else {
      await expect(result).resolves.toMatchObject({ model: "backup" });
      expect(attempted).toEqual(["picked", "backup"]);
    }
  },
);

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
});
afterEach(() => {
  supervisorSpawnMock.mockReset();
  vi.useRealTimers();
});

it.each([
  { mode: "no-output", startsTool: true, stopsFallback: true },
  { mode: "no-output", startsTool: false, stopsFallback: false },
  { mode: "overall", startsTool: true, stopsFallback: true },
] as const)(
  "$mode timeout, tool started: $startsTool -> fallback stopped: $stopsFallback",
  async ({ mode, startsTool, stopsFallback }) => {
    const noOutputMs = mode === "overall" ? 3_600_000 : NO_OUTPUT_MS;
    const started = createDeferred();
    const context = buildPreparedCliRunContext({
      runId: `timeout-${mode}-${startsTool}`,
      model: "fixture-model",
      config: { plugins: { enabled: false } },
      timeoutMs: mode === "overall" ? RUN_TIMEOUT_MS : 3_600_000,
      backend: {
        command: process.execPath,
        sessionMode: "none",
        reliability: {
          watchdog: {
            fresh: { minMs: noOutputMs, maxMs: noOutputMs },
          },
        },
      },
    });
    context.backendResolved.bundleMcp = false;
    context.executionTarget = {
      kind: "plugin",
      async *execute(execution) {
        if (startsTool) {
          yield TOOL;
        }
        started.resolve();
        await waitUntilAborted(execution);
      },
    };
    const run = execute(context).catch((error: unknown) => error);
    await started.promise;
    await vi.advanceTimersByTimeAsync(WORK_GRACE_MS + RUN_TIMEOUT_MS);
    const failure = await run;
    expect(failure).toMatchObject({ name: "FailoverError", cliTimeout: { mode } });
    expect(hasModelFallbackStop(failure)).toBe(stopsFallback);
  },
);
