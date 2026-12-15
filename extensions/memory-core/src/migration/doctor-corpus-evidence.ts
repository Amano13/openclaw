import path from "node:path";
import { listMemoryFiles } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  readMemoryCoreWorkspaceEntries,
  SESSION_BACKFILL_REWIND_NAMESPACE,
  writeMemoryCoreWorkspaceEntry,
} from "../dreaming-state.js";
import { SESSION_EVIDENCE_NAMESPACE, type SessionEvidence } from "../session-corpus-evidence.js";
import {
  quotationCandidate,
  quotationMatcher,
  type QuotationCandidate,
} from "../session-quotation-match.js";
import { extractPromotionKeys } from "../short-term-promotion-memory-write.js";
import {
  corpusLine,
  type RetiredFile,
  type MemoryNoteReader,
} from "./doctor-retired-memory-files.js";

export async function retainCorpusEvidence(
  workspaceDir: string,
  notes: MemoryNoteReader,
  sources: readonly RetiredFile[],
  targets: readonly { agentId: string; path: string }[],
) {
  const legacy = new Set<string>();
  const receipts = await readMemoryCoreWorkspaceEntries<unknown>({
    namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
    workspaceDir,
  });
  for (const { value } of receipts) {
    if (
      !isRecord(value) ||
      value.agentId !== undefined ||
      value.applied ||
      !Array.isArray(value.candidates)
    ) {
      continue;
    }
    for (const candidate of value.candidates) {
      if (
        isRecord(candidate) &&
        typeof candidate.stateKey === "string" &&
        typeof candidate.hash === "string" &&
        /^[a-f0-9]{40}$/u.test(candidate.hash)
      ) {
        legacy.add(candidate.stateKey.replace(":", "/"));
      }
    }
  }
  const evidence = new Map<string, SessionEvidence>();
  const candidates = new Map<string, QuotationCandidate>();
  for (const { corpus } of sources) {
    if (!corpus) {
      continue;
    }
    for (const raw of corpus.lines) {
      const match = corpusLine.exec(raw)!;
      const source = match[1]!;
      const snippet = match[3]!;
      const record: SessionEvidence = {
        source,
        day: corpus.day,
        line: Number(match[2]),
        manual: legacy.has(source),
      };
      evidence.set(sha256Hex(raw), record);
      const candidate = quotationCandidate(snippet);
      if (candidate) {
        candidates.set(candidate.hash, candidate);
        record.quote = { length: candidate.length, hash: candidate.hash };
      }
    }
  }
  const matcher = quotationMatcher(candidates.values());
  const retainedEntryKeys = new Set<string>();
  for (const file of await listMemoryFiles(
    workspaceDir,
    [path.join(workspaceDir, "DREAMS.md"), path.join(workspaceDir, "dreams.md")],
    undefined,
    undefined,
    false,
  )) {
    const relative = path.relative(workspaceDir, file);
    if (relative.startsWith(`memory${path.sep}.dreams${path.sep}`)) {
      continue;
    }
    const content = await notes.readText(relative);
    for (const key of extractPromotionKeys(content)) {
      retainedEntryKeys.add(key);
    }
    matcher.scan(content);
  }
  for (const { agentId, path: databasePath } of targets) {
    const missing = Array.from(candidates.values()).filter(
      ({ hash }) => !matcher.matches.has(hash),
    );
    if (!missing.length) {
      break;
    }
    const { runIndexedQuotationRead } = await import("../memory/manager-cpu-worker-runtime.js");
    for (const hash of await runIndexedQuotationRead({ agentId, databasePath }, missing)) {
      matcher.matches.add(hash);
    }
  }
  for (const [key, value] of evidence) {
    if (value.quote && !matcher.matches.has(value.quote.hash)) {
      delete value.quote;
    }
    if (value.manual || value.quote) {
      await writeMemoryCoreWorkspaceEntry({
        workspaceDir,
        namespace: SESSION_EVIDENCE_NAMESPACE,
        key,
        value,
      });
    }
  }
  return retainedEntryKeys;
}
