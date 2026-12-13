import fs from "node:fs/promises";
import path from "node:path";
import { createPermitPool } from "openclaw/plugin-sdk/concurrency-runtime";
import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  createPluginStateKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { openOpenClawAgentDatabase } from "openclaw/plugin-sdk/sqlite-runtime";
import {
  requireNativeSqliteDatabase,
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
  prepareAgentDatabaseStartupVerification,
  readOpenClawDatabaseQuarantineFailure,
  verifyAgentDatabaseStartupIntegrity,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { afterAll, beforeAll, expect } from "vitest";
import { readDailyIngestionState, readSessionIngestionState } from "./dreaming-ingestion-state.js";
import {
  configureMemoryCoreState,
  memoryCoreWorkspaceStateKey,
  openMemoryCoreStateStore,
  SHORT_TERM_LOCK_MAX_ENTRIES,
  SHORT_TERM_LOCK_NAMESPACE,
  SHORT_TERM_META_NAMESPACE,
  SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
  SHORT_TERM_RECALL_NAMESPACE,
  writeMemoryCoreWorkspaceEntries,
  writeMemoryCoreWorkspaceEntry,
} from "./dreaming-state.js";
import {
  ensureMemorySessionTombstones,
  recordMemorySessionTombstonesInDatabase,
} from "./memory-session-tombstones.js";
import { readPhaseSignalStore, readShortTermStore } from "./short-term-promotion-store.js";
import type { ShortTermLockEntry } from "./short-term-promotion-types.js";
import { normalizeShortTermRecallStore } from "./short-term-promotion-utils.js";

const MEMORY_CORE_PLUGIN_ID = "memory-core";

export function readMemoryForgetTombstonesForTest(params: { agentId: string }) {
  const { db } = openOpenClawAgentDatabase(params);
  return db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get("memory_session_tombstones")
    ? db
        .prepare(`SELECT session_id AS sessionId, agent_id AS agentId, reason,
        created_at AS createdAt FROM memory_session_tombstones
        WHERE agent_id = ? ORDER BY session_id`)
        .all(params.agentId)
    : [];
}

export function seedMemoryForgetTombstones(
  params: Parameters<typeof recordMemorySessionTombstonesInDatabase>[1],
): number {
  const db = requireNativeSqliteDatabase(openOpenClawAgentDatabase({ agentId: params.agentId }).db);
  ensureMemorySessionTombstones(db);
  return recordMemorySessionTombstonesInDatabase(db, params);
}

export async function verifyMemoryDatabaseCorruptionForTest(pathname: string): Promise<void> {
  const replacementPath = `${pathname}.replacement`;
  await fs.copyFile(pathname, replacementPath);
  await fs.rename(replacementPath, pathname);
  const env = { ...process.env };
  const controller = new AbortController();
  openOpenClawStateDatabase({ env });
  const verification = prepareAgentDatabaseStartupVerification(
    { agentId: "main", paths: [pathname], env, signal: controller.signal },
    {
      isCurrent: () => !controller.signal.aborted,
      verifyIntegrity: verifyAgentDatabaseStartupIntegrity,
    },
    createPermitPool(1),
  );
  try {
    expect(verification).toBeDefined();
    await verification!.verify();
    expect(
      readOpenClawDatabaseQuarantineFailure("agent", pathname, { env, fresh: true }),
    ).toMatchObject({
      name: "SqliteIntegrityError",
      message: expect.stringContaining("foreign_key_check"),
    });
  } finally {
    verification?.revoke();
    controller.abort();
  }
}

export async function seedMemoryIndexWithOrphanedProvenance(): Promise<string> {
  const database = openOpenClawAgentDatabase({ agentId: "main" });
  database.db.exec(`
    PRAGMA foreign_keys = OFF;
    INSERT INTO memory_index_chunks (
      id, path, source, start_line, end_line, hash, model, text, embedding, updated_at
    ) VALUES (
      'orphaned-chunk', 'memory/orphan.md', 'memory', 1, 1,
      'hash', 'none', 'orphaned memory', x'', 1
    );
    INSERT INTO memory_index_chunk_provenance (
      chunk_id, origin_class, session_kind, observed_at
    ) VALUES ('orphaned-chunk', 'agent', 'unknown', 1);
    DELETE FROM memory_index_chunks WHERE id = 'orphaned-chunk';
    PRAGMA foreign_keys = ON;
  `);
  expect(database.db.prepare("PRAGMA foreign_key_check").all()).toEqual([
    expect.objectContaining({
      table: "memory_index_chunk_provenance",
      parent: "memory_index_chunks",
    }),
  ]);
  await closeOpenClawAgentDatabasesAsync();
  await verifyMemoryDatabaseCorruptionForTest(database.path);
  return database.path;
}

export async function configureMemoryCoreStateForTests(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const testEnv = { ...env };
  configureMemoryCoreState(<T>(options: OpenKeyedStoreOptions) =>
    createPluginStateKeyedStoreForTests<T>(MEMORY_CORE_PLUGIN_ID, { ...options, env: testEnv }),
  );
}

export function resetMemoryCoreStateForTests(): void {
  configureMemoryCoreState((_options: OpenKeyedStoreOptions) => {
    throw new Error("memory-core SQLite state store is not configured");
  });
}

async function writeRawShortTermStore(
  workspaceDir: string,
  raw: unknown,
  metaKey: "recall" | "phase",
): Promise<void> {
  const record = asOptionalRecord(raw);
  const entries = asOptionalRecord(record?.entries);
  const updatedAt = record?.updatedAt;
  await Promise.all([
    writeMemoryCoreWorkspaceEntries({
      namespace:
        metaKey === "recall" ? SHORT_TERM_RECALL_NAMESPACE : SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
      workspaceDir,
      entries: entries ? Object.entries(entries).map(([key, value]) => ({ key, value })) : [],
    }),
    writeMemoryCoreWorkspaceEntry({
      namespace: SHORT_TERM_META_NAMESPACE,
      workspaceDir,
      key: metaKey,
      value: {
        updatedAt:
          typeof updatedAt === "string" && updatedAt.trim() ? updatedAt : new Date().toISOString(),
      },
    }),
  ]);
}

const shortTermLocks = () =>
  openMemoryCoreStateStore<ShortTermLockEntry>({
    namespace: SHORT_TERM_LOCK_NAMESPACE,
    maxEntries: SHORT_TERM_LOCK_MAX_ENTRIES,
  });

export const shortTermTestState = {
  SHORT_TERM_RECALL_MAX_ENTRIES: 512,
  SHORT_TERM_RECALL_MAX_SNIPPET_CHARS: 800,
  async readRecallStore(workspaceDir: string, nowIso: string) {
    return normalizeShortTermRecallStore(
      await readShortTermStore(workspaceDir, "recall", nowIso),
      nowIso,
    );
  },
  readPhaseSignalStore,
  writeRawRecallStore: (workspaceDir: string, raw: unknown) =>
    writeRawShortTermStore(workspaceDir, raw, "recall"),
  writeRawPhaseSignalStore: (workspaceDir: string, raw: unknown) =>
    writeRawShortTermStore(workspaceDir, raw, "phase"),
  async writeShortTermLock(workspaceDir: string, entry: ShortTermLockEntry) {
    await shortTermLocks().register(memoryCoreWorkspaceStateKey(workspaceDir), entry);
  },
};

export const dreamingTestState = {
  readDailyIngestionState,
  readSessionIngestionState,
};

export function createMemoryCoreTestHarness() {
  let fixtureRoot = "";

  beforeAll(async () => {
    await configureMemoryCoreStateForTests();
    fixtureRoot = await fs.mkdtemp(
      path.join(resolvePreferredOpenClawTmpDir(), "memory-core-test-fixtures-"),
    );
  });

  afterAll(async () => {
    if (!fixtureRoot) {
      return;
    }
    closeOpenClawAgentDatabasesForTest();
    await closeOpenClawStateDatabaseAsync();
    resetPluginStateStoreForTests();
    await fs.rm(fixtureRoot, { recursive: true, force: true });
    resetMemoryCoreStateForTests();
  });

  return {
    createTempWorkspace: (prefix: string) => fs.mkdtemp(path.join(fixtureRoot, prefix)),
  };
}
