import { EditorState, Prec, StateEffect, StateField } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorInfoField, editorLivePreviewField } from "obsidian";
import { markdownBlocks } from "./markdown-blocks";

const pendingDash = StateEffect.define<number>();
const dashSequence = StateField.define<{ end: number; text: "-" | "—" } | null>({
  create: () => null,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(pendingDash)) return { end: effect.value, text: "—" };
    }
    const before = transaction.startState;
    const { main, ranges } = before.selection;
    const next = transaction.newSelection.main;
    if (transaction.isUserEvent("input.type") && before.field(editorLivePreviewField, false) &&
      ranges.length === 1 && main.empty && !before.doc.lineAt(main.head).length &&
      transaction.newDoc.length === before.doc.length + 1 && next.empty && next.head === main.head + 1 &&
      transaction.newDoc.lineAt(next.head).text === "-") {
      return { end: next.head, text: "-" };
    }
    return transaction.docChanged || transaction.selection ? null : value;
  }
});

export function dividerDraftLine(state: EditorState) {
  const draft = state.field(dashSequence, false);
  if (!draft) return undefined;
  const line = state.doc.lineAt(draft.end);
  return line.text === draft.text ? line : undefined;
}

export const dividerInputExtension = [dashSequence, Prec.highest(EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  if (text !== "-" || from !== to || state.readOnly || view.composing ||
    state.selection.ranges.length !== 1 || !state.selection.main.empty || state.selection.main.head !== from ||
    !state.field(editorLivePreviewField, false) || state.field(editorInfoField, false)?.file?.extension !== "md") return false;

  const { doc } = state;
  const line = doc.lineAt(from);
  if (from !== line.to) return false;
  if (line.text === "-") {
    const block = markdownBlocks(doc.toString()).find(block => block.from <= line.from && block.to >= line.to);
    if (!block || block.kind === "code" || block.kind === "html" || block.kind === "math" || block.kind === "quote") return false;
    view.dispatch({
      changes: { from: line.from, to, insert: "—" },
      selection: { anchor: from },
      effects: pendingDash.of(from),
      userEvent: "input.type",
      scrollIntoView: true
    });
    return true;
  }
  if (line.text !== "—" || state.field(dashSequence)?.end !== from) return false;

  // A blank line prevents a Setext heading or a YAML frontmatter opener.
  const before = line.number === 1 || doc.line(line.number - 1).text.trim() ? "\n" : "";
  const reuseNextLine = line.number < doc.lines && !doc.line(line.number + 1).text.length;
  view.dispatch({
    changes: { from: line.from, to, insert: before + "---" + (reuseNextLine ? "" : "\n") },
    selection: { anchor: line.from + before.length + 4 },
    userEvent: "input.type",
    scrollIntoView: true
  });
  return true;
}))];
