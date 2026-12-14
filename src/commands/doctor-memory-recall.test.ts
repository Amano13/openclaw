import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { listMemoryFiles } from "../../packages/memory-host-sdk/src/host/internal.js";
import { createDoctorPrompterFixture } from "../flows/doctor-health-context.test-support.js";
import { appendMemoryHostEvent } from "../memory-host-sdk/events.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { maybeRepairMemoryRecallHealth } from "./doctor-memory-recall.js";

it.each(["keep", "export", "discard"] as const)(
  "applies %s only once to recorded Dreaming reports",
  async (choice) => {
    await withOpenClawTestState({ label: "retired-reports" }, async (state) => {
      const workspace = path.join(state.root, "workspace");
      const cfg = { agents: { defaults: { workspace } } };
      const folder = path.join(workspace, "memory/dreaming/light");
      await fs.mkdir(folder, { recursive: true });
      const reportPath = path.join(folder, "2026-01-01.md");
      const exported = path.join(workspace, "memory/dreaming/exported/light/2026-01-01.md");
      const content = "# Light Sleep\n\n- generated\n";
      const preserved = [
        "MEMORY.md",
        "DREAMS.md",
        "memory/2026-01-01.md",
        "memory/dreaming/light/2026-01-02.md",
        "transcript.jsonl",
      ];
      for (const file of preserved) {
        await fs.writeFile(path.join(workspace, file), "user data\n");
      }
      await fs.writeFile(reportPath, content);
      await appendMemoryHostEvent(workspace, {
        type: "memory.dream.completed",
        timestamp: new Date().toISOString(),
        outcome: "completed",
        phase: "light",
        lineCount: 1,
        storageMode: "separate",
        reportPath,
      });
      await maybeRepairMemoryRecallHealth({
        cfg,
        prompter: createDoctorPrompterFixture(true, false),
      });
      expect(await fs.readFile(reportPath, "utf8")).toBe(content);
      const prompter = createDoctorPrompterFixture(true, true);
      const select = vi.spyOn(prompter, "selectRuntimeRepair").mockResolvedValue(choice);
      await maybeRepairMemoryRecallHealth({ cfg, prompter });
      await maybeRepairMemoryRecallHealth({ cfg, prompter });
      expect(select).toHaveBeenCalledOnce();
      expect(await fs.readFile(reportPath, "utf8").catch(() => null)).toBe(
        choice === "keep" ? content : null,
      );
      expect(await fs.readFile(exported, "utf8").catch(() => null)).toBe(
        choice === "export" ? content : null,
      );
      if (choice === "export") {
        expect(await listMemoryFiles(workspace)).not.toContain(exported);
        expect(await listMemoryFiles(workspace, undefined, undefined, undefined, false)).toContain(
          exported,
        );
      }
      for (const file of preserved) {
        expect(await fs.readFile(path.join(workspace, file), "utf8")).toBe("user data\n");
      }
    });
  },
);
