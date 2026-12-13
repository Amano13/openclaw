import fs from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { decodeUtf8Input } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { readRegularFile, replaceFileAtomic } from "openclaw/plugin-sdk/security-runtime";
import { captureMemoryMutationAuthority } from "./memory-mutation-authority.js";
import { getMemoryWorkspaceMaintenance } from "./memory-workspace-files.js";
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
import { resolveWorkspaceCreationMode, type WorkspaceFileMode } from "./workspace-file-mode.js";

export const DREAMS_FILENAMES = ["DREAMS.md", "dreams.md"] as const;
export async function resolveDreamsPath(workspaceDir: string): Promise<string> {
  const files = getMemoryWorkspaceMaintenance(workspaceDir);
  if (files) {
    return await files.resolveDreamsPath();
  }
  for (const name of DREAMS_FILENAMES) {
    const target = path.join(workspaceDir, name);
    try {
      await fs.access(target);
      return target;
    } catch (err) {
      if (extractErrorCode(err) !== "ENOENT") {
        throw err;
      }
    }
  }
  return path.join(workspaceDir, DREAMS_FILENAMES[0]);
}

function isEmptyDreamsReadError(err: unknown, code: string | undefined): boolean {
  if (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "not-found" ||
    code === "not-file" ||
    code === "path-alias" ||
    code === "path-mismatch" ||
    code === "symlink"
  ) {
    return true;
  }
  return err instanceof Error && err.message === "path must be a regular file";
}

export async function readDreamsFile(dreamsPath: string, workspaceDir?: string): Promise<string> {
  const files = workspaceDir ? getMemoryWorkspaceMaintenance(workspaceDir) : undefined;
  if (files) {
    return await files.readDreams(dreamsPath);
  }
  try {
    return decodeUtf8Input(
      (await readRegularFile({ filePath: dreamsPath })).buffer,
      `DREAMS.md ${dreamsPath} (preserve the original and convert a copy to UTF-8 before retrying)`,
    );
  } catch (err) {
    if (isEmptyDreamsReadError(err, extractErrorCode(err))) {
      return "";
    }
    throw err;
  }
}

async function assertSafeDreamsPath(dreamsPath: string): Promise<void> {
  const stat = await fs.lstat(dreamsPath).catch((err: unknown) => {
    if (extractErrorCode(err) === "ENOENT") {
      return null;
    }
    throw err;
  });
  if (!stat) {
    return;
  }
  if (stat.isSymbolicLink()) {
    throw new Error("Refusing to write symlinked DREAMS.md");
  }
  if (!stat.isFile()) {
    throw new Error("Refusing to write non-file DREAMS.md");
  }
}

export async function writeDreamsFileAtomic(
  dreamsPath: string,
  content: string,
  workspaceDir?: string,
  workspaceFileMode?: WorkspaceFileMode,
): Promise<void> {
  const assertCurrent = captureMemoryMutationAuthority();
  assertCurrent?.();
  const files = workspaceDir ? getMemoryWorkspaceMaintenance(workspaceDir) : undefined;
  if (files) {
    return await files.writeDreams(dreamsPath, content, assertCurrent, workspaceFileMode);
  }
  const mode = resolveWorkspaceCreationMode(workspaceFileMode);
  await assertSafeDreamsPath(dreamsPath);
  await replaceFileAtomic({
    filePath: dreamsPath,
    content,
    dirMode: "preserve",
    mode,
    preserveExistingMode: true,
    tempPrefix: `${path.basename(dreamsPath)}.dreams`,
    throwOnCleanupError: true,
    assertBeforeMutation: assertCurrent,
  });
}

export async function updateDreamsFile<T>(params: {
  workspaceDir: string;
  workspaceFileMode?: WorkspaceFileMode;
  updater: (
    existing: string,
    dreamsPath: string,
  ) =>
    | Promise<{ content: string; result: T; shouldWrite?: boolean }>
    | {
        content: string;
        result: T;
        shouldWrite?: boolean;
      };
}): Promise<T> {
  return await withMemoryWorkspaceLock(params.workspaceDir, async () => {
    const dreamsPath = await resolveDreamsPath(params.workspaceDir);
    const existing = await readDreamsFile(dreamsPath, params.workspaceDir);
    const { content, result, shouldWrite = true } = await params.updater(existing, dreamsPath);
    if (shouldWrite) {
      await writeDreamsFileAtomic(
        dreamsPath,
        content.endsWith("\n") ? content : `${content}\n`,
        params.workspaceDir,
        params.workspaceFileMode,
      );
    }
    return result;
  });
}
