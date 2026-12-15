import { readMemoryCoreWorkspaceEntries, SESSION_EVIDENCE_NAMESPACE } from "./dreaming-state.js";

export { SESSION_EVIDENCE_NAMESPACE };
export type SessionEvidence = {
  source: string;
  origin?: { agentId: string; sessionId: string; kind: "sqlite" | "file" };
  line: number;
  day: string;
  manual: boolean;
  quote?: { length: number; hash: string };
};

export function readSessionEvidence(workspaceDir: string) {
  return readMemoryCoreWorkspaceEntries<SessionEvidence>({
    namespace: SESSION_EVIDENCE_NAMESPACE,
    workspaceDir,
  });
}

export function indexSessionQuotations(evidence: readonly { value: SessionEvidence }[]) {
  const byLength = new Map<number, Set<string>>();
  for (const {
    value: { quote },
  } of evidence) {
    if (!quote) {
      continue;
    }
    const hashes = byLength.get(quote.length) ?? new Set<string>();
    hashes.add(quote.hash);
    byLength.set(quote.length, hashes);
  }
  return byLength;
}
