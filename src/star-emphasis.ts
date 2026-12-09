import { Text } from "@codemirror/state";
import { markdownBlocks } from "./markdown-blocks";

export interface EmphasisPair {
  from: number;
  bodyFrom: number;
  bodyTo: number;
  to: number;
}

interface StarRun {
  from: number;
  to: number;
  literal: string;
  hiddenBefore: number;
  pair?: EmphasisPair;
}

interface StarLine {
  runs: StarRun[];
  pairs: EmphasisPair[];
  unfinishedWord: boolean;
}

const plainText = /^ {0,3}\*[\p{L}\p{N}\p{M}* \t.,!?…:;–—-]*$/u;
const letterOrDigit = /[\p{L}\p{N}]/u;
const wordCharacter = /[\p{L}\p{N}\p{M}]/u;

export function parseStarLine(text: string, start = 0): StarLine | null {
  if (!plainText.test(text) || !letterOrDigit.test(text) || /^ {0,3}\*[ \t]/.test(text)) return null;
  const runs: StarRun[] = [];
  const pairs: EmphasisPair[] = [];
  let opening: StarRun | undefined;
  for (const match of text.matchAll(/\*+/g)) {
    const literal = match[0];
    const from = match.index;
    const to = from + literal.length;
    const run: StarRun = { from: start + from, to: start + to, literal, hiddenBefore: 0 };
    runs.push(run);
    const previous = text[from - 1] ?? "";
    const next = text[to] ?? "";
    const canOpen = literal.length <= 3 && !wordCharacter.test(previous) && letterOrDigit.test(next);

    if (opening) {
      const openingWidth = opening.literal.length;
      const width = Math.min(openingWidth, literal.length);
      if (previous && !/\s/u.test(previous) &&
        (literal.length >= openingWidth || (openingWidth === 3 && literal.length === 2))) {
        const pair = { from: opening.to - width, bodyFrom: opening.to, bodyTo: run.from, to: run.from + width };
        opening.literal = opening.literal.slice(0, -width);
        opening.pair = run.pair = pair;
        run.literal = literal.slice(width);
        run.hiddenBefore = width;
        pairs.push(pair);
        opening = undefined;
        continue;
      }
      // Let Obsidian handle nested expressions.
      if (canOpen) return null;
    }
    opening = canOpen ? run : undefined;
  }
  const unfinishedWord = !!opening && /^\p{L}/u.test(text.slice(opening.to - start));
  return { runs, pairs, unfinishedWord };
}

const projections = new WeakMap<Text, Map<number, StarLine>>();

export function starLines(doc: Text): ReadonlyMap<number, StarLine> {
  const cached = projections.get(doc);
  if (cached) return cached;
  const result = new Map<number, StarLine>();
  const text = doc.toString();
  if (/^ {0,3}\*/m.test(text)) {
    for (const block of markdownBlocks(text)) {
      // A Setext underline changes the block kind without changing inline pairs.
      if (block.kind !== "paragraph" && block.kind !== "heading") continue;
      const end = doc.lineAt(block.to).number;
      for (let n = doc.lineAt(block.from).number; n <= end; n++) {
        const line = doc.line(n);
        const projection = parseStarLine(line.text, line.from);
        if (!projection) continue;
        if (projection.unfinishedWord && /[^\s*]\*+(?![\p{L}\p{N}*])/u.test(doc.sliceString(line.to, block.to))) continue;
        result.set(line.from, projection);
      }
    }
  }
  projections.set(doc, result);
  return result;
}
