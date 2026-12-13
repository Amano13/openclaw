import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enMemoryImport = {
  memoryImport: {
    unknownCollection: "Memory collection",
    claudeCode: "Claude Code",
    fileCountOne: "{count} file",
    fileCount: "{count} files",
    alreadyImported: "Conflicts: {count}",
    ready: "Ready",
    existing: "Conflict",
    destinationExists: "An item with this name already exists at the destination.",
    destinationNotFile: "Something else with this name is already there and can't be replaced.",
    importComplete: "Import complete",
    importIncomplete: "Import incomplete",
    importedCount: "{count} files imported",
    importedWithIssues: "{migrated} imported · {errors} failed · {conflicts} conflicts",
    reportSaved: "report saved",
    recoveryFile: "Recovery file",
    recoveryJournal: "Recovery journal",
    itemBackup: "Item backup",
    codexDescription: "Consolidated Codex memory files.",
    claudeDescription: "Claude Code per-project auto-memory files.",
    providerFallback: "Import agent memory into this agent workspace.",
    reviewFiles: "Review files",
    notFound: "Not found",
    noMemoryFound: "No memory to import yet on this computer.",
    source: "Source",
    destination: "Destination",
    selectedCount: "{count} selected",
    selectAtLeastOne: "Select at least one file",
    importSelected: "Import selected",
    confirmTitle: "Import from {provider}?",
    confirmDescription: "Copy {count} selected memory files into this agent workspace.",
    confirmReplace:
      "Existing destination files will be backed up in the migration report before replacement.",
    confirmBackup: "OpenClaw creates a verified pre-import backup before copying memory.",
    confirmImport: "Import memory",
    disconnected: "Reconnect to import memory.",
    adminRequired: "You need admin access to import memory.",
    loadFailed: "Couldn’t load memory imports. Try again.",
    errorDetailsUnavailable: "No error details available.",
    actionToast: {
      importForbidden: "You don’t have permission to import memory.",
      checkAccess: "Ask a Gateway admin to check your access.",
      importRejected: "The Gateway rejected the memory import request.",
      reviewImportPlan:
        "Cancel, choose Refresh, and review the destination agent and selected files.",
      importUnconfirmed: "Couldn’t confirm the memory import.",
      checkImportDestination:
        "Check the destination workspace or migration report before starting another import.",
    },
    title: "Import agent memory",
    subtitle:
      "Review Codex consolidated memory and Claude Code auto-memory before copying it into OpenClaw.",
    agent: "Destination agent",
    chooseAgent: "Choose an agent",
    replaceExisting: "Replace existing files",
    replaceHint: "Existing destination files are backed up before replacement.",
  },
} satisfies TranslationMap;

export const registerMemoryImportEnglish = Object.assign(
  () => {
    en.memoryImport = enMemoryImport.memoryImport;
  },
  { catalog: enMemoryImport },
);
