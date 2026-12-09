import { EditorSelection, EditorState, Prec, StateEffect, StateField, Text } from "@codemirror/state";
import { Decoration, DecorationSet, drawSelection, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { editorInfoField, editorLivePreviewField } from "obsidian";
import { dividerDraftLine } from "./divider-input";
import { MarkdownBlock, markdownBlocks } from "./markdown-blocks";
import { trailingStarsClass } from "./inline-emphasis";
import { starLines } from "./star-emphasis";

const starDivider = /^ {0,3}(?:\*[ \t]*){3,}$/;
const starEmphasisLine = /^ {0,3}(\*{2,}[ \t]+(?:\*+[ \t]+)*)?(\*+)([\p{L}\p{N}][\p{L}\p{N}\p{M} \t.,!?…:;]*)(\**)[ \t]*$/u;
const plainLine = Decoration.line({ class: "naitflow-plain-star-line" });
const plainText = "naitflow-plain-star-text";

class PlainStarLine extends WidgetType {
  constructor(private readonly text: string, private readonly blockClasses?: string) { super(); }
  override eq(other: PlainStarLine): boolean { return this.text === other.text && this.blockClasses === other.blockClasses; }
  toDOM(view: EditorView): HTMLElement {
    const element = view.dom.ownerDocument.createElement(this.blockClasses ? "div" : "span");
    element.className = this.blockClasses ? `${plainText} ${this.blockClasses}` : plainText;
    element.textContent = this.text;
    return element;
  }
  override coordsAt(element: HTMLElement, offset: number): DOMRect | null {
    const text = element.firstChild;
    if (!text) return null;
    const range = element.ownerDocument.createRange();
    range.setStart(text, offset);
    range.collapse(true);
    return range.getBoundingClientRect();
  }
  override ignoreEvent(): boolean { return false; }
}

interface StarRow {
  from: number;
  to: number;
  text: string;
  divider: boolean;
  literalPrefix: boolean;
  markers: { at: number; text: string }[];
}

function starRows(doc: Text): StarRow[] {
  const candidates: StarRow[] = [];
  const projections = starLines(doc);
  for (let n = 1; n <= doc.lines; n++) {
    const { from, to, text } = doc.line(n);
    if (!text.trimStart().startsWith("*")) continue;
    const divider = starDivider.test(text);
    const [, prefix = "", opening = "", body = "", closing = ""] = starEmphasisLine.exec(text) ?? [];
    // Keep an incomplete pair visible while the user is still typing its closing stars.
    if (divider || (opening && (opening.length > 3 || opening.length !== closing.length || /[ \t]$/.test(body)) &&
      !projections.has(from))) {
      const literalPrefix = !!prefix || /^\p{N}/u.test(body);
      const markers = !divider && (literalPrefix || closing)
        ? Array.from(text.matchAll(/\*+/g), match => ({ at: match.index, text: match[0] }))
        : [];
      candidates.push({ from, to, text, divider, literalPrefix, markers });
    }
  }
  if (!candidates.length) return candidates;

  const blocks = markdownBlocks(doc.toString());
  let block = 0;
  return candidates.filter(row => {
    while (blocks[block] && blocks[block]!.to < row.from) block++;
    const context = blocks[block];
    if (!context || context.from > row.from || ["code", "math", "html"].includes(context.kind)) return false;
    // A closing delimiter on a later line can still belong to this paragraph.
    return row.divider || row.literalPrefix || !/[^\s*]\*+(?![\p{L}\p{N}*])/u.test(doc.sliceString(row.to, context.to));
  });
}

function isMarkdownPreview(state: EditorState): boolean {
  return state.field(editorLivePreviewField, false) === true && state.field(editorInfoField, false)?.file?.extension === "md";
}

function literalLayout(doc: Text, rows: readonly StarRow[], draft: ReturnType<typeof dividerDraftLine>): MarkdownBlock[] | undefined {
  const edits = rows.filter(row => row.divider).map(row => ({
    from: row.from, to: row.to, text: row.text.replace(/\*/g, "x")
  }));
  if (draft) {
    // Keep the preceding paragraph's spacing through the first two keystrokes.
    edits.push({ from: draft.from, to: draft.to, text: " " });
    edits.sort((a, b) => a.from - b.from);
  }
  if (!edits.length) return undefined;
  // This text is used for spacing only. Keep the original offsets.
  let text = "", from = 0;
  for (const row of edits) {
    text += doc.sliceString(from, row.from) + row.text;
    from = row.to;
  }
  return markdownBlocks(text + doc.sliceString(from));
}

function decorate(state: EditorState, rows: StarRow[], layout: readonly MarkdownBlock[] | undefined, heldRow: number | null, focused: boolean): DecorationSet {
  const decorations = [];
  let index = 0;
  for (const row of rows) {
    if (focused && row.from !== heldRow && state.selection.ranges.some(range => range.from <= row.to && range.to >= row.from)) {
      decorations.push(plainLine.range(row.from));
      // One replacement per run also covers marker ranges Obsidian has removed from the DOM.
      for (const marker of row.markers) {
        const from = row.from + marker.at;
        const widget = new PlainStarLine(marker.text);
        decorations.push(Decoration.replace({ widget, inclusive: true }).range(from, from + marker.text.length));
      }
    } else {
      let blockClasses: string | undefined;
      if (row.divider) {
        while (layout?.[index] && layout[index]!.to < row.from) index++;
        const block = layout?.[index];
        blockClasses = "cm-line naitflow-plain-star-line";
        if (block?.kind === "paragraph" && block.from === row.from) blockClasses += " naitflow-paragraph-block-start";
        if (block?.kind === "paragraph" && block.to === row.to) blockClasses += " naitflow-paragraph-block-end";
        if (block?.listKind === "bullet" && block.to === row.to) blockClasses += " naitflow-bullet-block-end";
      }
      const widget = new PlainStarLine(row.text, blockClasses);
      decorations.push(Decoration.replace({ widget, block: row.divider }).range(row.from, row.to));
    }
  }
  return Decoration.set(decorations);
}

const holdStarRow = StateEffect.define<number | null>();
const editorFocus = StateEffect.define<boolean>();
const noStarRows = {
  rows: [] as StarRow[], layout: undefined as MarkdownBlock[] | undefined,
  decorations: Decoration.none, heldRow: null as number | null, focused: false
};

const starDecorations = StateField.define({
  create(state) {
    if (!isMarkdownPreview(state)) return noStarRows;
    const rows = starRows(state.doc);
    const layout = literalLayout(state.doc, rows, dividerDraftLine(state));
    return { rows, layout, decorations: decorate(state, rows, layout, null, false), heldRow: null, focused: false };
  },
  update(value, transaction) {
    const rescan = transaction.docChanged || !isMarkdownPreview(transaction.startState);
    let heldRow = rescan ? null : value.heldRow;
    let focused = value.focused || transaction.isUserEvent("input") || transaction.isUserEvent("delete");
    for (const effect of transaction.effects) {
      if (effect.is(holdStarRow)) heldRow = effect.value;
      if (effect.is(editorFocus)) focused = effect.value;
    }
    if (!isMarkdownPreview(transaction.state)) return focused ? { ...noStarRows, focused } : noStarRows;
    if (!rescan && !transaction.selection && heldRow === value.heldRow && focused === value.focused) return value;
    const rows = rescan ? starRows(transaction.newDoc) : value.rows;
    const draft = dividerDraftLine(transaction.state);
    const previousDraft = dividerDraftLine(transaction.startState);
    const layout = rescan || draft?.from !== previousDraft?.from ? literalLayout(transaction.newDoc, rows, draft) : value.layout;
    return { rows, layout, decorations: decorate(transaction.state, rows, layout, heldRow, focused), heldRow, focused };
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations)
});

export function literalStarLayout(state: EditorState): readonly MarkdownBlock[] | undefined {
  return state.field(starDecorations, false)?.layout;
}

function widgetPosition(view: EditorView, event: MouseEvent): number | null {
  const target = event.target as Element | null;
  const widget = target?.closest?.(`.${plainText}, .${trailingStarsClass}`);
  const text = widget?.firstChild;
  if (!widget || !text) return null;
  const from = view.posAtDOM(widget);
  if (widget.classList.contains(trailingStarsClass)) {
    const bounds = widget.getBoundingClientRect();
    const length = text.textContent?.length ?? 0;
    const caret = widget.ownerDocument.caretRangeFromPoint?.(event.clientX, event.clientY);
    const range = widget.ownerDocument.createRange();
    let left = 0, right = length;
    if (caret?.startContainer === text) {
      left = right = caret.startOffset;
    }
    // Stars and spaces can have different widths.
    while (left < right) {
      const offset = Math.floor((left + right) / 2);
      range.setStart(text, offset);
      range.setEnd(text, offset + 1);
      const glyph = range.getBoundingClientRect();
      if (event.clientX > (glyph.left + glyph.right) / 2) left = offset + 1;
      else right = offset;
    }
    if (event.clientX >= bounds.right) left = length;
    return from + Number(widget.getAttribute("data-hidden-before")) + left;
  }
  if (widget.classList.contains("cm-line")) {
    const bounds = widget.ownerDocument.createRange();
    bounds.selectNodeContents(widget);
    // The browser can resolve whitespace after a block widget to the next DOM line.
    if (event.clientX >= bounds.getBoundingClientRect().right) return from + (text.textContent?.length ?? 0);
  }
  const range = view.dom.ownerDocument.caretRangeFromPoint?.(event.clientX, event.clientY);
  if (!range || range.startContainer !== text) return null;
  return from + range.startOffset;
}

// Clicking a replacement should put the cursor on the character that was clicked.
const starSelection = EditorView.mouseSelectionStyle.of((view, event) => {
  if (event.detail !== 1) return null;
  const start = widgetPosition(view, event);
  if (start === null) return null;
  let anchor = start;
  let selection = view.state.selection;
  return {
    get(current, extend, multiple) {
      const head = current === event ? anchor : widgetPosition(view, current) ??
        view.posAtCoords({ x: current.clientX, y: current.clientY }, false);
      if (extend) return selection.replaceRange(selection.main.extend(head));
      const lineEnd = head === view.state.doc.lineAt(head).to;
      const range = anchor === head && lineEnd ? EditorSelection.cursor(head, -1) : EditorSelection.range(anchor, head);
      return multiple ? selection.addRange(range) : EditorSelection.create([range]);
    },
    update(update) {
      if (!update.docChanged) return;
      anchor = update.changes.mapPos(anchor);
      selection = selection.map(update.changes);
    }
  };
});

const holdDuringMouseSelection = ViewPlugin.fromClass(class {
  private readonly document: Document;
  private readonly window: Window;
  private readonly initialFocusFrame: number;
  private frame = 0;

  constructor(private readonly view: EditorView) {
    this.document = view.dom.ownerDocument;
    this.window = this.document.defaultView!;
    // Opening a different file can replace the editor state without changing DOM focus.
    this.initialFocusFrame = this.window.requestAnimationFrame(() => {
      if (view.state.field(starDecorations).focused !== view.hasFocus) {
        view.dispatch({ effects: editorFocus.of(view.hasFocus) });
      }
    });
  }

  start(event: MouseEvent): void {
    const target = event.target as Element | null;
    const widget = target?.closest?.(`.cm-line.${plainText}`);
    if (event.button !== 0 || !widget || !this.view.contentDOM.contains(widget)) return;
    this.clearMouseHold();
    const line = this.view.state.doc.lineAt(this.view.posAtDOM(widget));
    // Obsidian keeps its divider widget active until the native mouse selection ends.
    this.view.dispatch({ effects: holdStarRow.of(line.from) });
    this.document.addEventListener("mouseup", this.release, { capture: true, once: true });
    this.window.addEventListener("blur", this.release, { once: true });
  }

  private readonly release = (): void => {
    this.clearMouseHold();
    this.frame = this.window.requestAnimationFrame(() => {
      this.frame = 0;
      this.view.dispatch({ effects: holdStarRow.of(null) });
    });
  };

  private clearMouseHold(): void {
    this.document.removeEventListener("mouseup", this.release, true);
    this.window.removeEventListener("blur", this.release);
    this.window.cancelAnimationFrame(this.frame);
  }

  destroy(): void {
    this.clearMouseHold();
    this.window.cancelAnimationFrame(this.initialFocusFrame);
  }
}, {
  eventObservers: { mousedown(event) { this.start(event); } }
});

export const literalStarLinesExtension = Prec.highest([
  starDecorations, EditorView.focusChangeEffect.of((_state, focusing) => editorFocus.of(focusing)),
  holdDuringMouseSelection, starSelection, drawSelection()
]);
