import { Extension, type Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep, Step, Transform, type Mappable } from "@tiptap/pm/transform";
import type { DocumentLiveStamp, DocumentLiveStep } from "@paperclipai/shared/document-live";
import { stepsBetween } from "../replace-document";

export interface PendingStep {
  step: Step;
  inverted: Step;
  continuesOwnText?: boolean;
  isMerge?: boolean;
}

export interface CollabState {
  stamp: DocumentLiveStamp | null;
  pending: readonly PendingStep[];
  ownTextEnd?: number | null;
  isCompact?: boolean;
}

const collabKey = new PluginKey<CollabState>("documentCollab");
const MAX_LOOSE_STEPS = 100;
const DETACHED: CollabState = { stamp: null, pending: [] };

export const DocumentCollab = Extension.create({
  name: "documentCollab",
  addProseMirrorPlugins() {
    return [
      new Plugin<CollabState>({
        key: collabKey,
        historyPreserveItems: true,
        state: {
          init: () => DETACHED,
          apply(transaction, state) {
            const next = transaction.getMeta(collabKey) as CollabState | undefined;
            const ownTextEnd = state.ownTextEnd == null ? null : transaction.mapping.map(state.ownTextEnd, -1);
            if (next) return { ...next, ownTextEnd, isCompact: next.pending.length > 0 && (next.isCompact ?? state.isCompact) };
            if (!state.stamp || !transaction.docChanged) return state;
            const added = transaction.steps.map((step, index) => ({
              step,
              inverted: step.invert(transaction.docs[index]!),
              continuesOwnText: index > 0 || (step instanceof ReplaceStep && step.from === state.ownTextEnd),
            }));
            return { ...state, pending: [...state.pending, ...added], ownTextEnd: transaction.selection.head };
          },
        },
      } as ConstructorParameters<typeof Plugin<CollabState>>[0]),
    ];
  },
});

export function collabState(state: EditorState): CollabState {
  return collabKey.getState(state) ?? DETACHED;
}

export function withCollab(transaction: Transaction, next: CollabState): Transaction {
  return transaction.setMeta(collabKey, next);
}

export function setCollab(editor: Editor, next: CollabState) {
  editor.view.dispatch(withCollab(editor.state.tr, next).setMeta("addToHistory", false));
}

function joinSteps(first: PendingStep, second: PendingStep): PendingStep | null {
  const steps = [first.step, second.step];
  if (!steps.every((step): step is ReplaceStep => step instanceof ReplaceStep) || Boolean(first.isMerge) !== Boolean(second.isMerge)) return null;
  const isTyping = steps.every(({ from, to, slice }) => from === to && slice.openStart === 0 && slice.openEnd === 0);
  if (!isTyping && !steps.every(({ slice }) => slice.size === 0)) return null;
  const step = first.step.merge(second.step);
  const inverted = second.inverted.merge(first.inverted);
  return step && inverted && { ...first, step, inverted };
}

export function compactPending(editor: Editor, sentCount: number) {
  const { stamp, pending } = collabState(editor.state);
  if (pending.length - sentCount <= MAX_LOOSE_STEPS) return;
  const compact = pending.slice(0, sentCount);
  for (const entry of pending.slice(sentCount)) {
    const joined = compact.length > sentCount ? joinSteps(compact.at(-1)!, entry) : null;
    if (joined) compact[compact.length - 1] = joined;
    else compact.push(entry);
  }
  setCollab(editor, { stamp, pending: compact, isCompact: true });
}

export function confirmedTransform(state: EditorState): Transform {
  const transform = new Transform(state.doc);
  const { pending } = collabState(state);
  for (let index = pending.length - 1; index >= 0; index -= 1) transform.step(pending[index]!.inverted);
  return transform;
}

export function applySteps(doc: ProseMirrorNode, steps: readonly Step[]): ProseMirrorNode {
  const transform = new Transform(doc);
  for (const step of steps) transform.step(step);
  return transform.doc;
}

export function withInverses(doc: ProseMirrorNode, steps: readonly Step[]): PendingStep[] {
  const transform = new Transform(doc);
  return steps.map((step) => {
    const inverted = step.invert(transform.doc);
    transform.step(step);
    return { step, inverted };
  });
}

export function readSteps(schema: Schema, steps: readonly DocumentLiveStep[]): Step[] {
  return steps.map((step) => Step.fromJSON(schema, step));
}

function insertionOf(step: Step, mapping: Mappable): Step | null {
  if (!(step instanceof ReplaceStep) || step.slice.size === 0 || step.slice.openStart > 0 || step.slice.openEnd > 0) return null;
  const position = mapping.map(step.from, -1);
  return new ReplaceStep(position, position, step.slice);
}

function afterOwnText(step: Step, mapping: Mappable): Step | null {
  if (!(step instanceof ReplaceStep) || step.from !== step.to) return step.map(mapping);
  const position = mapping.map(step.from, -1);
  return new ReplaceStep(position, position, step.slice);
}

function wouldRemoveMore(step: Step, mapped: Step | null): boolean {
  return step instanceof ReplaceStep && mapped instanceof ReplaceStep && mapped.to - mapped.from > step.to - step.from;
}

function rebase(
  transaction: Transform,
  pending: readonly PendingStep[],
  over: readonly Step[],
  { keepsAdded = false }: { keepsAdded?: boolean } = {},
): PendingStep[] {
  for (let index = pending.length - 1; index >= 0; index -= 1) transaction.step(pending[index]!.inverted);
  for (const step of over) transaction.step(step);
  const rebased: PendingStep[] = [];
  let mapFrom = pending.length;
  for (const { step, continuesOwnText, isMerge } of pending) {
    const mapping = transaction.mapping.slice(mapFrom);
    mapFrom -= 1;
    const direct = continuesOwnText ? afterOwnText(step, mapping) : step.map(mapping);
    const mapped = [keepsAdded && wouldRemoveMore(step, direct) ? null : direct, insertionOf(step, mapping)]
      .find((candidate) => candidate && !transaction.maybeStep(candidate).failed);
    if (!mapped) continue;
    (transaction.mapping as unknown as { setMirror: (from: number, to: number) => void }).setMirror(mapFrom, transaction.steps.length - 1);
    rebased.push({ step: mapped, inverted: mapped.invert(transaction.docs.at(-1)!), continuesOwnText, isMerge });
  }
  return rebased;
}

export function mergeDocuments(base: ProseMirrorNode, mine: ProseMirrorNode, theirs: ProseMirrorNode): ProseMirrorNode {
  const transform = new Transform(mine);
  rebase(transform, withInverses(base, stepsBetween(base, mine)), stepsBetween(base, theirs), { keepsAdded: true });
  return transform.doc;
}

export function receiveSteps(
  state: EditorState,
  steps: readonly Step[],
  ownCount: number,
  stamp: DocumentLiveStamp,
): { transaction: Transaction; confirmed: readonly PendingStep[] } {
  const { pending: all, ownTextEnd, isCompact: wasCompact } = collabState(state);
  const pending = all.slice(ownCount);
  const over = steps.slice(ownCount);
  const { tr } = state;
  const isCompact = wasCompact || pending.length + over.length > MAX_LOOSE_STEPS;
  const next = (rest: readonly PendingStep[]): CollabState => ({ stamp, pending: rest, isCompact });
  const own = all.slice(0, ownCount);
  if (over.length === 0) return { transaction: withCollab(tr, next(pending)).setMeta("addToHistory", false), confirmed: own };
  const transform = isCompact ? new Transform(state.doc) : tr;
  const rebased = rebase(transform, pending, over);
  if (isCompact) for (const step of stepsBetween(state.doc, transform.doc)) tr.step(step);
  if (state.selection instanceof TextSelection) {
    const { anchor, head } = state.selection;
    const side = state.selection.empty && head !== ownTextEnd ? 1 : -1;
    const place = (position: number) => tr.doc.resolve(transform.mapping.map(position, side));
    tr.setSelection(TextSelection.between(place(anchor), place(head), 1));
  }
  if (!isCompact) tr.setMeta("rebased", pending.length);
  return {
    transaction: withCollab(tr, next(rebased)).setMeta("addToHistory", false),
    confirmed: [...own, ...over.map((step, index) => ({ step, inverted: step.invert(transform.docs[pending.length + index]!) }))],
  };
}

export function describeSchema(schema: Schema): string {
  const describe = (types: Record<string, { spec: { attrs?: object; content?: string; group?: string } }>) =>
    Object.entries(types).map(([name, { spec }]) => `${name}(${Object.keys(spec.attrs ?? {}).sort().join(",")})${spec.content ?? ""}`).sort().join(";");
  const text = `${describe(schema.nodes)}|${describe(schema.marks)}`;
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = (Math.imul(hash, 31) + text.charCodeAt(index)) | 0;
  return `1:${text.length}:${(hash >>> 0).toString(36)}`;
}
