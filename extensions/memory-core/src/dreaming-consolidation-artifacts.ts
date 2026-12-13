import { createHash } from "node:crypto";
import {
  readMemoryCoreWorkspaceEntries,
  writeMemoryCoreWorkspaceEntries,
  DREAMING_MEMORY_BACKUP_NAMESPACE,
} from "./dreaming-state.js";
import { pruneMemoryEntryOrigins } from "./memory-entry-origins.js";
import { extractPromotionKeys } from "./short-term-promotion-memory-write.js";

const CONSOLIDATION_BACKUP_LIMIT = 8;

type ConsolidationBackup = {
  createdAt: string;
  content: string;
  contentHash: string;
};

export function readMemoryPreimages(workspaceDir: string) {
  return readMemoryCoreWorkspaceEntries<ConsolidationBackup>({
    namespace: DREAMING_MEMORY_BACKUP_NAMESPACE,
    workspaceDir,
  });
}

export async function storeMemoryPreimage(params: {
  workspaceDir: string;
  content: string;
  nowMs: number;
  agentIds: readonly string[];
  retainedEntryKeys: ReadonlySet<string>;
}): Promise<Set<string>> {
  const current = await readMemoryPreimages(params.workspaceDir);
  const createdAt = new Date(params.nowMs).toISOString();
  const contentHash = createHash("sha256").update(params.content).digest("hex");
  const entries = [
    ...current,
    {
      key: `${createdAt}:${contentHash.slice(0, 12)}`,
      value: { createdAt, content: params.content, contentHash },
    },
  ]
    .toSorted((left, right) => left.value.createdAt.localeCompare(right.value.createdAt))
    .slice(-CONSOLIDATION_BACKUP_LIMIT);
  await writeMemoryCoreWorkspaceEntries({
    namespace: DREAMING_MEMORY_BACKUP_NAMESPACE,
    workspaceDir: params.workspaceDir,
    entries,
  });
  const retainedKeys = new Set(entries.flatMap(({ value }) => extractPromotionKeys(value.content)));
  await pruneMemoryEntryOrigins({
    workspaceDir: params.workspaceDir,
    agentIds: params.agentIds,
    entryKeys: current.flatMap(({ value }) => extractPromotionKeys(value.content)),
    retainedEntryKeys: new Set([...retainedKeys, ...params.retainedEntryKeys]),
  });
  return retainedKeys;
}
