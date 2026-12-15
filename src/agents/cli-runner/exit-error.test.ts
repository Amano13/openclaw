import { describe, expect, it } from "vitest";
import type { FailoverError } from "../failover-error.js";
import { createCliExitFailoverError } from "./exit-error.js";

const context: Pick<FailoverError, "provider" | "model" | "sessionId" | "lane"> = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  sessionId: "session-1",
  lane: "run",
};

const RESUME_AT_ARG = "--resume-session-at";
const CHECKPOINT_UUID = "11111111-2222-3333-4444-555555555555";

it.each([
  { message: "Request failed", metadata: {}, stderr: "", reason: "timeout" },
  {
    message: "Could not initialize CLI",
    metadata: { status: 401 },
    stderr: "429 Too Many Requests",
    reason: "auth",
  },
  {
    message: "Could not initialize CLI",
    metadata: {},
    stderr: "429 Too Many Requests",
    reason: "unknown",
  },
  {
    message: "CLI command failed",
    metadata: {},
    stderr: "429 Too Many Requests",
    reason: "rate_limit",
  },
  {
    message: "Request failed",
    metadata: { status: 401 },
    stderr: "429 Too Many Requests",
    reason: "auth",
  },
  {
    message: "HTTP 401: Invalid API key",
    metadata: {},
    stderr: "429 Too Many Requests",
    reason: "auth",
  },
  {
    message: "HTTP 402: insufficient credits",
    metadata: {},
    stderr: "429 Too Many Requests",
    reason: "billing",
  },
])("preserves final CLI evidence: $message $reason", ({ message, metadata, stderr, reason }) => {
  const record = (text: string, fields = {}) =>
    JSON.stringify({ type: "result", is_error: true, errors: [text], ...fields });
  const stdout = [record("429 Too Many Requests"), record(message, metadata)].join("\n");
  expect(
    createCliExitFailoverError({ context, candidates: [stderr, stdout], retryEmptyFailure: false }),
  ).toMatchObject({
    message,
    reason,
  });
});

function classifyExit(
  candidates: readonly string[],
  resume: { resumeAtArg?: string; resumeCheckpointId?: string },
) {
  return createCliExitFailoverError({
    context,
    candidates,
    retryEmptyFailure: false,
    ...resume,
  });
}

describe("createCliExitFailoverError resume rejection", () => {
  it("classifies Claude Code's missing-checkpoint rejection as an expired session", () => {
    const error = classifyExit([`No message found with message.uuid of: ${CHECKPOINT_UUID}`], {
      resumeAtArg: RESUME_AT_ARG,
      resumeCheckpointId: CHECKPOINT_UUID,
    });
    expect(error.reason).toBe("session_expired");
    expect(error.code).toBe("cli_resume_at_unsupported");
  });

  it("reads the rejected checkpoint out of the structured result record", () => {
    const record = JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: [`No message found with message.uuid of: ${CHECKPOINT_UUID}`],
    });
    const error = classifyExit([record], {
      resumeAtArg: RESUME_AT_ARG,
      resumeCheckpointId: CHECKPOINT_UUID,
    });
    expect(error.reason).toBe("session_expired");
    expect(error.code).toBe("cli_resume_at_unsupported");
  });

  it("keeps classifying an unsupported resume option as an expired session", () => {
    const error = classifyExit(["error: unknown option '--resume-session-at'"], {
      resumeAtArg: RESUME_AT_ARG,
    });
    expect(error.reason).toBe("session_expired");
    expect(error.code).toBe("cli_resume_at_unsupported");
  });

  it("ignores a missing-checkpoint message that names a different checkpoint", () => {
    const error = classifyExit(
      ["No message found with message.uuid of: 99999999-8888-7777-6666-555555555555"],
      { resumeAtArg: RESUME_AT_ARG, resumeCheckpointId: CHECKPOINT_UUID },
    );
    expect(error.reason).toBe("unknown");
  });

  it("keeps unrelated unknown failures untouched", () => {
    const error = classifyExit(["something else went wrong"], {
      resumeAtArg: RESUME_AT_ARG,
      resumeCheckpointId: CHECKPOINT_UUID,
    });
    expect(error.reason).toBe("unknown");
  });
});

describe("createCliExitFailoverError Claude Code login", () => {
  it("classifies a Claude Code login that reached its time limit as an auth failure", () => {
    const error = createCliExitFailoverError({
      context: { ...context, provider: "claude-cli" },
      candidates: [
        "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs",
      ],
      retryEmptyFailure: false,
    });
    expect(error.reason).toBe("auth");
    expect(error.status).toBe(401);
  });
});
