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

function importSourceSpans(content: string) {
  const citations = new Map<
    number,
    { end: number; quoteDepth: number; citation: RegExpExecArray }
  >();
  const comments = new Map<number, { quoteDepth: number; content: string }>();
  const ranges = new Map<number, { end: number; topLevel: boolean }>();
  let quoteDepth = 0;
  let paragraph = false;
  for (const token of markdown.parse(content, {})) {
    if (token.type === "blockquote_open" || token.type === "blockquote_close") {
      quoteDepth += token.nesting;
    }
    if (token.type === "list_item_open" && token.map) {
      ranges.set(token.map[0], { end: token.map[1], topLevel: token.level === 1 });
    }
    if (token.type === "html_block" && token.map && token.map[1] === token.map[0] + 1) {
      comments.set(token.map[0], { quoteDepth, content: token.content.trimEnd() });
    }
    if (paragraph && token.type === "inline" && token.map) {
      const [start, end] = token.map;
      const contentLines = token.content.split("\n");
      let limit = ranges.get(start)?.end ?? end;
      for (let offset = contentLines.length - 1; offset >= 0; offset--) {
        const line = contentLines[offset]!.trimStart();
        const citation = IMPORT_CITATION.exec(line);
        if (citation?.index === 0) {
          citations.set(start + offset, {
            end: offset === 0 ? limit : Math.min(limit, end),
            quoteDepth,
            citation,
          });
          limit = start + offset;
        }
      }
    }
    paragraph = token.type === "paragraph_open";
  }
  return { citations, comments, ranges };
}

export function indexSessionImportItems(content: string, lines: readonly string[]) {
  const items = new Map<number, ImportItem>();
  if (!content.includes("<!-- openclaw:session-import:")) {
    return items;
  }
  const { citations, comments, ranges } = importSourceSpans(content);
  let nextImport = lines.length;
  for (let start = lines.length - 1; start >= 0; start--) {
    const first = lines[start]!;
    const range = ranges.get(start);
    const span = citations.get(start);
    const citation = span?.citation ?? IMPORT_CITATION.exec(first);
    const limit = span?.end ?? range?.end;
    let marker = markerInLine(first, limit ? citation : null);
    let end = start + 1;
    if (limit && (marker || citation)) {
      const stop = Math.min(limit + 1, nextImport);
      for (let i = end; i < stop; i++) {
        const comment = comments.get(i);
        if (i === limit && (!comment || comment.quoteDepth !== (span?.quoteDepth ?? 0))) {
          break;
        }
        const line = comment?.content ?? lines[i]!;
        const next = markerInLine(line, i < limit ? citation : null);
        if (i === limit && (!next || i !== end || line.slice(0, next.index).trim())) {
          break;
        }
        if (next) {
          if (marker || !citation || !matchesCitation(next, citation)) {
            break;
          }
          items.delete(i);
          marker = next;
        }
        if (line.trim()) {
          end = i + 1;
        }
      }
    }
    if (marker) {
      const edited = !range?.topLevel || end > start + 1 || range.end > nextImport;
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
      if (span && matchesCitation(marker, span.citation)) {
        nextImport = start;
      }
    }
  }
  return items;
}
