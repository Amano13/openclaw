import { createHash } from "node:crypto";
import path from "node:path";
import { root } from "@openclaw/fs-safe/root";
import { note } from "../../packages/terminal-core/src/note.js";
import { resolveWorkspaceStateIdentity } from "../agents/workspace-state-identity.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { listStoredMemoryHostEvents } from "../memory-host-sdk/event-store.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import { resolveActiveMemoryBackendConfig } from "../plugins/memory-runtime.js";
import { resolveMemoryDoctorAgentScopes } from "./doctor-memory-scope.js";
import type { DoctorPrompter } from "./doctor-prompter.js";
import { maybeRepairWorkspaceMemoryHealth } from "./doctor-workspace.js";

const reportTitles = { light: "Light Sleep", rem: "REM Sleep" };
const exportDir = "memory/dreaming/exported";

async function retireReports(workspaceDir: string, prompter: DoctorPrompter) {
  const events = await listStoredMemoryHostEvents({ workspaceDir, type: "memory.dream.completed" });
  if (!events.length) {
    return;
  }
  const { workspaceKey } = resolveWorkspaceStateIdentity(workspaceDir);
  const kept = createCorePluginStateKeyedStore<boolean>({
    ownerId: "core:doctor",
    namespace: "kept-dreaming-reports",
    maxEntries: 10000,
    overflowPolicy: "reject-new",
  });
  if (await kept.lookup(workspaceKey)) {
    return;
  }
  const files = await root(workspaceDir, {
    hardlinks: "reject",
    symlinks: "reject",
    mutationSymlinks: "reject",
  });
  const reports = new Map<string, string>();
  for (const {
    value: { event, recordedAt },
  } of events) {
    if (
      event.type !== "memory.dream.completed" ||
      event.outcome !== "completed" ||
      event.phase === "deep" ||
      !event.reportPath ||
      event.storageTruncated
    ) {
      continue;
    }
    const name = path.basename(event.reportPath);
    const relative = path.join("memory", "dreaming", event.phase, name);
    if (
      !/^\d{4}-\d{2}-\d{2}\.md$/.test(name) ||
      event.reportPath !== path.join(workspaceDir, relative) ||
      event.inlinePath !== path.join(workspaceDir, "memory", name)
    ) {
      continue;
    }
    const file = await files.read(relative).catch(() => undefined);
    if (!file || file.stat.mtimeMs >= recordedAt + 1) {
      continue;
    }
    const daily = await files.read(path.join("memory", name)).catch(() => undefined);
    const title = reportTitles[event.phase];
    const start = `## ${title}\n<!-- openclaw:dreaming:${event.phase}:start -->\n`;
    const end = `\n<!-- openclaw:dreaming:${event.phase}:end -->`;
    const parts = daily?.buffer.toString("utf8").split(start);
    if (parts?.length !== 2 || !parts[1]) {
      continue;
    }
    const block = parts[1].split(end);
    if (block.length !== 2 || !file.buffer.equals(Buffer.from(`# ${title}\n\n${block[0]}\n`))) {
      continue;
    }
    reports.set(relative, createHash("sha256").update(file.buffer).digest("hex"));
  }
  if (!reports.size) {
    return;
  }
  const choice = await prompter.selectRuntimeRepair<"keep" | "export" | "discard">(
    {
      message: `Dreaming was retired. What should happen to ${reports.size} generated report(s) under ${path.join(workspaceDir, "memory/dreaming")}? Notes, diary, saved memories and transcripts stay in place.`,
      initialValue: "keep",
      options: [
        { value: "keep", label: "Keep in place" },
        { value: "export", label: `Move to ${exportDir} in this workspace` },
        { value: "discard", label: "Permanently discard these reports" },
      ],
    },
    undefined,
  );
  if (!choice) {
    return;
  }
  if (choice === "keep") {
    await kept.register(workspaceKey, true);
    return;
  }
  for (const [relative, hash] of reports) {
    const file = await files.read(relative);
    if (createHash("sha256").update(file.buffer).digest("hex") !== hash) {
      throw new Error(`Report changed during review: ${relative}. Run Doctor again.`);
    }
    if (choice === "export") {
      const dest = path.join(exportDir, path.relative("memory/dreaming", relative));
      await files.mkdir(path.dirname(dest), { private: true });
      await files.move(relative, dest, { overwrite: false });
    } else if (choice === "discard") {
      await files.remove(relative, { recursive: false });
    }
  }
}

export async function maybeRepairMemoryRecallHealth({
  cfg,
  prompter,
}: {
  cfg: OpenClawConfig;
  prompter: DoctorPrompter;
}): Promise<void> {
  const scopes = resolveMemoryDoctorAgentScopes(cfg);
  const reviewed = new Set<string>();
  for (const { agentId, workspaceDir } of scopes) {
    try {
      if (resolveActiveMemoryBackendConfig({ cfg, agentId })?.backend !== "provider-runtime") {
        await maybeRepairWorkspaceMemoryHealth({
          prompter,
          scope: { agentId, workspaceDir, labelAgent: scopes.length > 1 },
        });
      }
      if (
        prompter.repairMode.canPrompt &&
        !prompter.repairMode.updateInProgress &&
        !reviewed.has(workspaceDir)
      ) {
        reviewed.add(workspaceDir);
        await retireReports(workspaceDir, prompter);
      }
    } catch (error) {
      note(
        `Memory repair for ${agentId} could not be completed: ${formatErrorMessage(error)}`,
        "Memory search",
      );
    }
  }
}
