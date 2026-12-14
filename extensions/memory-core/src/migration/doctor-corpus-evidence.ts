import path from "node:path";
import { root } from "@openclaw/fs-safe/root";
import { listMemoryFiles } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  readMemoryCoreWorkspaceEntries,
  SESSION_BACKFILL_REWIND_NAMESPACE,
  writeMemoryCoreWorkspaceEntry,
} from "../dreaming-state.js";
import { SESSION_EVIDENCE_NAMESPACE, type SessionEvidence } from "../session-corpus-evidence.js";
import { extractPromotionKeys } from "../short-term-promotion-memory-write.js";
import { corpusLine, type RetiredFile } from "./doctor-retired-memory-files.js";

export async function retainCorpusEvidence(
  workspaceDir: string,
  rootReal: string,
  sources: readonly RetiredFile[],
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
  const byPrefix = new Map<string, Map<string, SessionEvidence[]>>();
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
      if (snippet.length >= 12) {
        const prefix = snippet.slice(0, 12);
        const group = byPrefix.get(prefix) ?? new Map<string, SessionEvidence[]>();
        const records = group.get(snippet) ?? [];
        records.push(record);
        group.set(snippet, records);
        byPrefix.set(prefix, group);
      }
    }
  }
  const notes = await root(rootReal, {
    mkdir: false,
    hardlinks: "allow",
    symlinks: "reject",
    maxBytes: Infinity,
  });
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
    for (const line of content.split(/\r?\n/u)) {
      if (line.includes("<!-- openclaw:session-import:")) {
        continue;
      }
      for (const start of line.matchAll(/(?:User|Assistant): /gu)) {
        const text = line.slice(start.index);
        const matches = byPrefix.get(text.slice(0, 12));
        if (!matches) {
          continue;
        }
        for (const [snippet, records] of matches) {
          if (text.startsWith(snippet)) {
            const quote = { length: snippet.length, hash: sha256Hex(snippet) };
            for (const record of records) {
              record.quote = quote;
            }
          }
        }
      }
    }
  }
  for (const [key, value] of evidence) {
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
