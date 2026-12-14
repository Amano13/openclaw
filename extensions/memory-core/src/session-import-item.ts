import { parseUsageCountedSessionIdFromFileName } from "openclaw/plugin-sdk/session-key-runtime";

const IMPORT_MARKER = /(?:^|\s)<!-- openclaw:session-import:([^:\s]+):([^:\s]+):[\w-]{43} -->\s*$/u;

const IMPORT_START = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[([^/\s]+)\/sessions\/([^\]]+)#L\d+\]/u;

function markdownIndent(prefix: string) {
  let column = 0;
  for (const character of prefix) {
    column += character === "\t" ? 4 - (column % 4) : 1;
  }
  return column;
}

export function readSessionImportItem(lines: readonly string[], start: number) {
  const first = lines[start] ?? "";
  const citation = IMPORT_START.exec(first);
  let marker = IMPORT_MARKER.exec(first);
  let end = start;
  if (citation) {
    const contentColumn = markdownIndent(citation[1]!);
    for (let i = start + 1; i < lines.length; i++) {
      const next = lines[i]!;
      const indent = next.search(/\S/u);
      if (indent < 0) {
        continue;
      }
      if (
        markdownIndent(next.slice(0, indent)) < contentColumn &&
        (i > end + 1 || /^\s*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>|```|~~~)/u.test(next))
      ) {
        break;
      }
      const nextMarker = IMPORT_MARKER.exec(next);
      if (nextMarker) {
        const source = citation[3]!.split("/").at(-1)!;
        if (
          marker ||
          nextMarker[1] !== citation[2] ||
          (nextMarker[2] !== source &&
            nextMarker[2] !== parseUsageCountedSessionIdFromFileName(source))
        ) {
          break;
        }
        marker = nextMarker;
      }
      end = i;
    }
  }
  if (!marker) {
    return undefined;
  }
  const separator = end + 2 < lines.length && /^\r?$/u.test(lines[end + 1]!);
  return {
    agentId: marker[1],
    sessionId: marker[2]!,
    edited: end !== start,
    after: end + (separator ? 2 : 1),
  };
}
