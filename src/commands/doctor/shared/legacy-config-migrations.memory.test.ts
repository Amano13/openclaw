import { expect, it } from "vitest";
import { findLegacyConfigIssues } from "../../../config/legacy.js";
import { LEGACY_CONFIG_MIGRATIONS } from "./legacy-config-migrations.js";

it("retires only bundled Dreaming settings once", () => {
  const dreaming = { enabled: true };
  const memoryPolicy = { excludeSessions: { channels: ["test"] } };
  const entries = {
    "memory-core": { enabled: true, config: { dreaming, memoryPolicy } },
    "memory-lancedb": { config: { dreaming, autoRecall: true } },
    custom: { config: { dreaming } },
  };
  const raw = { plugins: { entries } };
  const migrate = () => {
    const changes: string[] = [];
    for (const migration of LEGACY_CONFIG_MIGRATIONS) {
      migration.apply(raw, changes);
    }
    return changes;
  };
  expect(findLegacyConfigIssues(raw)).toHaveLength(2);
  expect(migrate()).toHaveLength(2);
  expect(entries).toEqual({
    "memory-core": { enabled: true, config: { memoryPolicy } },
    "memory-lancedb": { config: { autoRecall: true } },
    custom: { config: { dreaming: { enabled: true } } },
  });
  expect(findLegacyConfigIssues(raw)).toEqual([]);
  expect(migrate()).toEqual([]);
});
