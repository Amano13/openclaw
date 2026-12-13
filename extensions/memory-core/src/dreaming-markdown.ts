import path from "node:path";
import { replaceFileAtomic } from "openclaw/plugin-sdk/security-runtime";
import { getMemoryWorkspaceMaintenance } from "./memory-workspace-files.js";
import { resolveWorkspaceCreationMode, type WorkspaceFileMode } from "./workspace-file-mode.js";
export async function replaceDreamingMarkdownFile(
  filePath: string,
  content: string,
  workspaceDir?: string,
  workspaceFileMode?: WorkspaceFileMode,
): Promise<void> {
  const files = workspaceDir ? getMemoryWorkspaceMaintenance(workspaceDir) : undefined;
  if (files) {
    return await files.replaceReport(filePath, content, workspaceFileMode);
  }
  const mode = resolveWorkspaceCreationMode(workspaceFileMode);
  await replaceFileAtomic({
    filePath,
    content,
    dirMode: "preserve",
    mode,
    preserveExistingMode: true,
    tempPrefix: `${path.basename(filePath)}.dreaming`,
    syncTempFile: true,
    syncParentDir: true,
    throwOnCleanupError: true,
  });
}
