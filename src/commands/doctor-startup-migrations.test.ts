import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { loadCronJobsStore, saveCronJobsStore } from "../cron/store.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as retirement from "./doctor-retired-memory.js";
import { planDoctorStartupMigrations } from "./doctor-startup-migrations.js";

afterEach(() => vi.restoreAllMocks());

it.each(["legacy-source", "archived-session"] as const)(
  "converges every registered startup owner on unchanged %s input",
  async (fixture) => {
    await withOpenClawTestState(
      { label: "startup-owner-contract", env: { OPENAI_API_KEY: "synthetic-offline-key" } },
      async (state) => {
        const cfg = {
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: { model: "openai/gpt-5.5" },
          },
          plugins: { enabled: false },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline contract"));
        if (fixture === "legacy-source") {
          const source = state.statePath("cron", "jobs-quarantine.json");
          fs.mkdirSync(path.dirname(source), { recursive: true });
          fs.writeFileSync(source, JSON.stringify({ version: 1, jobs: [] }));
        } else {
          await saveCronJobsStore(state.statePath("cron", "jobs.json"), {
            version: 1,
            jobs: [makeCronJob({ id: "archived-job", enabled: false })],
          });
          await replaceSessionEntry(
            { agentId: "main", sessionKey: "agent:main:cron:archived-job" },
            { sessionId: "archived-job", updatedAt: 1, archivedAt: 1 },
          );
        }
        const owners = await planDoctorStartupMigrations({ cfg, env: state.env });
        if (fixture === "legacy-source") {
          expect(owners.some((owner) => owner.pending === "work")).toBe(true);
        }
        for (const owner of owners) {
          if (owner.pending !== "work") {
            continue;
          }
          const result = await owner.apply();
          expect(
            result.changes.length,
            `${owner.id} must write when it plans work`,
          ).toBeGreaterThan(0);
          const next = await planDoctorStartupMigrations({ cfg, env: state.env });
          expect(next.find((entry) => entry.id === owner.id)?.pending, owner.id).toBe("none");
        }
      },
    );
  },
);

it.each(["healthy", "planning", "apply"] as const)(
  "retires only the managed sweep with %s workspace retirement",
  async (failure) => {
    await withOpenClawTestState({ label: "retired-sweep" }, async (state) => {
      const store = state.statePath("cron", "jobs.json");
      const name = "Memory Dreaming Promotion";
      const authored = makeCronJob({ id: "authored", name, enabled: false });
      await saveCronJobsStore(store, {
        version: 1,
        jobs: [
          makeCronJob({
            id: "managed",
            name,
            declarationKey: "memory-core:memory-dreaming-promotion",
            payload: {
              kind: "agentTurn",
              message: "__openclaw_memory_core_short_term_promotion_dream__",
            },
          }),
          authored,
        ],
      });
      const plan = () =>
        planDoctorStartupMigrations({ cfg: { plugins: { enabled: false } }, env: state.env });
      const error = new Error("workspace unavailable");
      const planner = vi.spyOn(retirement, "planRetiredMemoryStartup");
      if (failure === "planning") {
        planner.mockRejectedValueOnce(error);
      }
      if (failure === "apply") {
        planner.mockResolvedValueOnce({
          id: "retired-memory-state",
          pending: "work",
          databasePaths: [],
          apply: async () => {
            throw error;
          },
        });
      }
      const run = async () => {
        for (const migration of await plan()) {
          if (migration.pending === "work") {
            await migration.apply();
          }
        }
      };
      if (failure === "healthy") {
        await run();
      } else {
        await expect(run()).rejects.toBe(error);
      }
      expect((await loadCronJobsStore(store)).jobs).toEqual([
        expect.objectContaining({
          id: authored.id,
          name,
          payload: authored.payload,
          enabled: false,
        }),
      ]);
      expect((await plan()).every((owner) => owner.pending === "none")).toBe(true);
    });
  },
);
