import { readMemoryCoreWorkspaceEntries } from "./dreaming-state.js";

export const SESSION_EVIDENCE_NAMESPACE = "memory-session-lineage";
export type SessionEvidence = {
  source: string;
  line: number;
  day: string;
  manual: boolean;
  quotedLines: string[];
};

export function readSessionEvidence(workspaceDir: string) {
  return readMemoryCoreWorkspaceEntries<SessionEvidence>({
    namespace: SESSION_EVIDENCE_NAMESPACE,
    workspaceDir,
  });
}
