import { EditorSelection, EditorState, findClusterBreak, Prec, Range } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, keymap, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";
import { editorInfoField, editorLivePreviewField } from "obsidian";
import { EmphasisPair, parseStarLine, starLines } from "./star-emphasis";

const projectedLine = Decoration.line({ class: "naitflow-star-edit-line" });
const emphasisBodies = [
  Decoration.mark({ class: "naitflow-star-italic" }),
  Decoration.mark({ class: "naitflow-star-bold" }),
  Decoration.mark({ class: "naitflow-star-bold naitflow-star-italic" })
];
export const trailingStarsClass = "naitflow-trailing-star";

class LiteralStars extends WidgetType {
  constructor(private readonly text: string, private readonly hiddenBefore: number) { super(); }
  override eq(other: LiteralStars): boolean {
    return this.text === other.text && this.hiddenBefore === other.hiddenBefore;
  }
  toDOM(view: EditorView): HTMLElement {
    const span = view.dom.ownerDocument.createElement("span");
    span.className = trailingStarsClass;
    span.dataset.hiddenBefore = String(this.hiddenBefore);
    span.textContent = this.text;
    return span;
  }
  override coordsAt(element: HTMLElement, offset: number): DOMRect | null {
    if (!element.firstChild) return null;
    const range = element.ownerDocument.createRange();
    range.setStart(element.firstChild, Math.min(this.text.length, Math.max(0, offset - this.hiddenBefore)));
    range.collapse(true);
    return range.getBoundingClientRect();
  }
  override ignoreEvent(): boolean { return false; }
}

// Obsidian supplies this external module alongside its CodeMirror instance.
const { syntaxTree } = require("@codemirror/language") as {
  syntaxTree(state: EditorState): { iterate(options: {
    from: number; to: number; enter(node: { name: string; from: number; to: number }): void;
  }): void };
};

function inMarkdownPreview(state: EditorState): boolean {
  return !!state.field(editorLivePreviewField, false) && state.field(editorInfoField, false)?.file?.extension === "md";
}

function emphasisMarks(view: EditorView): DecorationSet {
  const { state } = view;
  if (!inMarkdownPreview(state)) return Decoration.none;
  const ranges: Range<Decoration>[] = [];
  const projections = starLines(state.doc);
  const tree = syntaxTree(state);
  let scannedTo = -1;
  for (const visible of view.visibleRanges) {
    const first = state.doc.lineAt(visible.from);
    const last = state.doc.lineAt(visible.to);
    const from = Math.max(scannedTo + 1, first.from);
    const to = last.to;
    if (from >= to) continue;
    scannedTo = to;
    for (let n = first.number; n <= last.number; n++) {
      const line = state.doc.line(n);
      const projection = projections.get(line.from);
      if (!projection || line.from < from) continue;
      ranges.push(projectedLine.range(line.from));
      for (const run of projection.runs) {
        const widget = run.literal ? new LiteralStars(run.literal, run.hiddenBefore) : undefined;
        ranges.push(Decoration.replace({ pair: run.pair, widget }).range(run.from, run.to));
      }
      for (const pair of projection.pairs) {
        ranges.push(emphasisBodies[pair.bodyFrom - pair.from - 1]!.range(pair.bodyFrom, pair.bodyTo));
      }
    }
    let opening: { from: number; to: number; lineEnd: number; stars: string } | undefined;
    tree.iterate({ from, to, enter(node) {
      if (!/(?:^|_)formatting-(?:em|strong)(?:_|$)/.test(node.name)) return;
      const line = state.doc.lineAt(node.from);
      if (projections.has(line.from)) {
        opening = undefined;
        return;
      }
      const stars = state.sliceDoc(node.from, node.to);
      const closing = /formatting-(?:em|strong)-end(?:_|$)/.test(node.name);
      // Obsidian may tokenize only part of an unfinished or oversized run.
      const complete = /^\*{1,3}$/.test(stars) && line.text[node.from - line.from - 1] !== "*" &&
        line.text[node.to - line.from] !== "*";
      if (complete && closing) {
        if (opening?.stars === stars && node.to <= opening.lineEnd && opening.to < node.from) {
          const pair: EmphasisPair = { from: opening.from, bodyFrom: opening.to, bodyTo: node.from, to: node.to };
          const hidden = Decoration.replace({ pair });
          ranges.push(hidden.range(pair.from, pair.bodyFrom), hidden.range(pair.bodyTo, pair.to));
        }
        opening = undefined;
      } else {
        opening = complete ? { from: node.from, to: node.to, lineEnd: line.to, stars } : undefined;
      }
    } });
  }
  return Decoration.set(ranges, true);
}

export const marks = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = emphasisMarks(view); }
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state) ||
      inMarkdownPreview(update.startState) !== inMarkdownPreview(update.state)) {
      this.decorations = emphasisMarks(update.view);
    }
  }
}, {
  decorations: value => value.decorations
});

function pastMarker(view: EditorView, pos: number, forward: boolean): number {
  let result = pos;
  view.plugin(marks)?.decorations.between(pos, pos, (from, to, mark) => {
    const pair: EmphasisPair | undefined = mark.spec.pair;
    if (pair && pos >= pair.from && pos <= pair.to) {
      result = forward ? Math.max(result, Math.min(to, pair.to)) : Math.min(result, Math.max(from, pair.from));
    }
  });
  return result;
}

function extendedSelection(view: EditorView, anchor: number, head: number) {
  // Selecting visible characters up to the edge of a word must leave its delimiters intact.
  const from = Math.min(anchor, head), to = Math.max(anchor, head);
  for (const pos of [anchor, head]) {
    view.plugin(marks)?.decorations.between(pos, pos, (_from, _to, mark) => {
      const pair: EmphasisPair = mark.spec.pair;
      if (!pair) return;
      if (from >= pair.from && to <= pair.to && from < pair.bodyTo && to > pair.bodyFrom) {
        anchor = Math.max(pair.bodyFrom, Math.min(pair.bodyTo, anchor));
        head = Math.max(pair.bodyFrom, Math.min(pair.bodyTo, head));
      }
    });
  }
  return EditorSelection.range(anchor, head);
}

function move(view: EditorView, forward: boolean, extend: boolean): boolean {
  const { main, ranges } = view.state.selection;
  if (!view.plugin(marks)?.decorations.size || ranges.length !== 1 || (!main.empty && !extend)) return false;
  if (view.bidiSpans(view.state.doc.lineAt(main.head)).some(span => span.level !== 0)) return false;
  const start = pastMarker(view, main.head, forward);
  const next = view.moveByChar(EditorSelection.cursor(start), forward);
  const head = pastMarker(view, next.head, forward);
  if (next.head === head && start === main.head) return false;
  view.dispatch({ selection: extend ? extendedSelection(view, main.anchor, head) : EditorSelection.cursor(head),
    scrollIntoView: true, userEvent: "select" });
  return true;
}

// Backspace or Delete from outside the pair should reach its visible text.
function deleteAtMarker(view: EditorView, forward: boolean): boolean {
  const { main, ranges } = view.state.selection;
  if (ranges.length !== 1) return false;
  let pair: EmphasisPair | undefined;
  view.plugin(marks)?.decorations.between(main.from, main.from, (_from, _to, mark) => {
    const candidate: EmphasisPair = mark.spec.pair;
    if (!candidate || main.from < candidate.from || main.from > candidate.to) return;
    if (main.empty ? (forward ? main.head <= candidate.bodyFrom : main.head >= candidate.bodyTo) :
      main.from <= candidate.bodyFrom && main.to >= candidate.bodyTo && main.to <= candidate.to) pair = candidate;
  });
  if (!pair) return false;
  const body = view.state.sliceDoc(pair.bodyFrom, pair.bodyTo);
  const next = findClusterBreak(body, forward ? 0 : body.length, forward);
  let from = forward ? pair.bodyFrom : pair.bodyFrom + next;
  let to = forward ? pair.bodyFrom + next : pair.bodyTo;
  if (!main.empty || (from === pair.bodyFrom && to === pair.bodyTo)) {
    from = pair.from;
    to = pair.to;
  }
  view.dispatch({ changes: { from, to }, scrollIntoView: true, userEvent: forward ? "delete.forward" : "delete.backward" });
  return true;
}

const editingKeys = keymap.of([
  { key: "Backspace", run: v => deleteAtMarker(v, false) },
  { key: "Delete", run: v => deleteAtMarker(v, true) },
  { key: "ArrowRight", run: v => move(v, true, false), shift: v => move(v, true, true) },
  { key: "ArrowLeft", run: v => move(v, false, false), shift: v => move(v, false, true) }
]);

const movePastTypedStar = EditorState.transactionFilter.of(transaction => {
  const { startState, newDoc, newSelection } = transaction;
  const before = startState.selection.main;
  const after = newSelection.main;
  if (!transaction.isUserEvent("input.type") || !inMarkdownPreview(startState) ||
    startState.selection.ranges.length !== 1 || newSelection.ranges.length !== 1 ||
    !before.empty || !after.empty || after.head !== before.head + 1 ||
    newDoc.length !== startState.doc.length + 1 || newDoc.sliceString(before.head, after.head) !== "*") return transaction;

  const previous = starLines(startState.doc).get(startState.doc.lineAt(before.head).from)?.pairs
    .find(pair => pair.bodyTo === before.head);
  if (!previous) return transaction;
  const line = newDoc.lineAt(after.head);
  const next = parseStarLine(line.text, line.from)?.runs
    .find(run => run.from === previous.bodyTo && run.hiddenBefore === previous.to - previous.bodyTo);
  if (!next?.literal) return transaction;
  return [transaction, { selection: EditorSelection.cursor(next.from + next.hiddenBefore + 1), sequential: true }];
});

const moveNewlinePastMarkers = EditorState.transactionFilter.of(transaction => {
  const { startState, newDoc, newSelection } = transaction;
  const before = startState.selection.main;
  const after = newSelection.main;
  if (!transaction.isUserEvent("input") || !inMarkdownPreview(startState) ||
    startState.selection.ranges.length !== 1 || newSelection.ranges.length !== 1 ||
    !before.empty || !after.empty || newDoc.length <= startState.doc.length) return transaction;

  const line = startState.doc.lineAt(before.head);
  const pair = starLines(startState.doc).get(line.from)?.pairs
    .find(candidate => before.head >= candidate.bodyTo && before.head < candidate.to);
  if (!pair) return transaction;

  let inserted = "";
  transaction.changes.iterChanges((from, to, newFrom, newTo, text) => {
    if (from === before.head && from === to && newFrom === from && newTo === after.head &&
      newDoc.length - startState.doc.length === text.length) inserted = text.toString();
  });
  if (!/^\n[ \t]*$/.test(inserted)) return transaction;

  // Keep the stock line break and indentation, moving them beyond the hidden delimiters.
  const end = pair.to + inserted.length;
  return [transaction, { changes: [{ from: before.head, to: after.head }, { from: end, insert: inserted }],
    selection: EditorSelection.cursor(end), sequential: true }];
});

export const inlineEmphasisExtension = Prec.highest([marks, editingKeys, movePastTypedStar, moveNewlinePastMarkers]);
