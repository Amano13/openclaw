import MarkdownIt from "markdown-it";
import { parseUsageCountedSessionIdFromFileName } from "openclaw/plugin-sdk/session-key-runtime";

const IMPORT_IDENTITY = /<!-- openclaw:session-import:([^:\s]+):([^:\s]+):([\w-]{43}) -->/gu;
const IMPORT_MARKER = new RegExp(`(?:^|\\s)${IMPORT_IDENTITY.source}\\s*$`, "u");
const IMPORT_CITATION = /\[([^/\s]+)\/sessions\/([^\]]+)#L\d+\]/u;
const markdown = new MarkdownIt("commonmark").disable("inline");

type ImportItem = {
  hash: string;
  agentId: string;
  sessionId: string;
  edited: boolean;
  lineCount: number;
};

export function* retainedSessionImportHashes(content: string, agentId: string) {
  for (const match of content.matchAll(IMPORT_IDENTITY)) {
    if (match[1] === agentId) {
      yield match[3]!;
    }
  }
}

function matchesCitation(marker: RegExpExecArray, citation: RegExpExecArray) {
  const source = citation[2]!.split("/").at(-1)!;
  return (
    marker[1] === citation[1] &&
    (marker[2] === source || marker[2] === parseUsageCountedSessionIdFromFileName(source))
  );
}

function markerInLine(line: string, citation?: RegExpExecArray | null) {
  const trailing = IMPORT_MARKER.exec(line);
  if (trailing || !citation) {
    return trailing;
  }
  for (const marker of line.matchAll(IMPORT_IDENTITY)) {
    if (matchesCitation(marker, citation)) {
      return marker;
    }
  }
  return null;
}

export function sessionImportBoundary(hash: string) {
  return `<!-- openclaw:session-import-end:${hash} -->`;
}

export function indexSessionImportItems(content: string, lines: readonly string[]) {
  const items = new Map<number, ImportItem>();
  if (!content.includes("<!-- openclaw:session-import:")) {
    return items;
  }
  const paragraphs = new Map<number, number>();
  const ranges = new Map<number, { end: number; topLevel: boolean }>();
  for (const token of markdown.parse(content, {})) {
    if (token.type === "paragraph_open" && token.level === 0 && token.map) {
      paragraphs.set(token.map[0], token.map[1]);
    }
    if (token.type === "list_item_open" && token.map) {
      ranges.set(token.map[0], { end: token.map[1], topLevel: token.level === 1 });
    }
  }
  for (let start = 0; start < lines.length; start++) {
    const first = lines[start]!;
    const range = ranges.get(start);
    const citation = IMPORT_CITATION.exec(first);
    const paragraphEnd =
      citation && first.trimStart().startsWith(citation[0]) ? paragraphs.get(start) : undefined;
    const limit = range?.end ?? paragraphEnd;
    let marker = markerInLine(first, limit ? citation : null);
    let end = start + 1;
    if (limit && (marker || citation)) {
      const stop = range ? Math.min(limit + 1, lines.length) : limit;
      for (let i = end; i < stop; i++) {
        const line = lines[i]!;
        const next = markerInLine(line, i < limit ? citation : null);
        if (i === limit && (!next || i !== end || line.slice(0, next.index).trim())) {
          break;
        }
        if (next) {
          if (marker || !citation || !matchesCitation(next, citation)) {
            break;
          }
          marker = next;
        }
        if (line.trim()) {
          end = i + 1;
        }
      }
    }
    if (marker) {
      const edited = !range?.topLevel || end > start + 1;
      if (lines[end]?.trimEnd() === sessionImportBoundary(marker[3]!)) {
        end++;
      }
      const separator = end + 1 < lines.length && /^\r?$/u.test(lines[end]!);
      items.set(start, {
        hash: marker[3]!,
        agentId: marker[1]!,
        sessionId: marker[2]!,
        edited,
        lineCount: end - start + (separator ? 1 : 0),
      });
      start = end - 1;
    }
  }
  return items;
}
