import { StateEffect, StateField, type EditorState } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import type { SemanticSpan } from '../src/semantic';

const setSymbols = StateEffect.define<SemanticSpan[]>();
const symbols = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    if (transaction.docChanged) value = Decoration.none;
    for (const effect of transaction.effects) if (effect.is(setSymbols)) {
      value = Decoration.set(effect.value.filter((span) => span.from >= 0 && span.to <= transaction.newDoc.length && span.from < span.to).map((span) =>
        Decoration.mark({ class: `symbol-${span.kind}${span.static ? ' symbol-static' : ''}${span.deprecated ? ' symbol-deprecated' : ''}` }).range(span.from, span.to)), true);
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field)
});

const LINKABLE = new Set(['type', 'method', 'field', 'parameter', 'variable', 'constant', 'annotation']);
/**
 * Is the text between `from` and `to` a symbol the language server already classified (class, method, field, variable…)?
 * `undefined` means this document has no semantic data yet (or it was just edited), so the caller has to ask the server.
 */
export function linkableAt(state: EditorState, from: number, to: number): boolean | undefined {
  const set = state.field(symbols, false);
  if (!set || set.size === 0) return undefined;
  let found = false;
  set.between(from, to, (_from, _to, value) => {
    const kind = /symbol-(\w+)/.exec(String(value.spec.class))?.[1];
    if (kind && LINKABLE.has(kind)) { found = true; return false; }
  });
  return found;
}

export function semanticHighlighting(load: (text: string, signal: AbortSignal) => Promise<SemanticSpan[]>) {
  return [symbols, ViewPlugin.fromClass(class {
    timer?: ReturnType<typeof setTimeout>;
    pending?: AbortController;
    disposed = false;
    constructor(readonly view: EditorView) { this.schedule(); }
    update(update: ViewUpdate) { if (update.docChanged) this.schedule(); }
    schedule() {
      clearTimeout(this.timer);
      this.pending?.abort();
      this.timer = setTimeout(() => { void this.refresh(); }, 650);
    }
    async refresh() {
      const controller = this.pending = new AbortController();
      const document = this.view.state.doc;
      try {
        const result = await load(document.toString(), controller.signal);
        if (!this.disposed && !controller.signal.aborted && this.view.state.doc === document) this.view.dispatch({ effects: setSymbols.of(result) });
      } catch { /* Syntax colors remain available while the language server imports the project. */ }
    }
    destroy() { this.disposed = true; clearTimeout(this.timer); this.pending?.abort(); }
  })];
}
