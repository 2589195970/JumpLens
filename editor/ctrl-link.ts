import { syntaxTree } from '@codemirror/language';
import { StateEffect, StateField, type EditorState } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';

/**
 * Like IntelliJ: while Ctrl (Cmd on macOS) is held, the symbol under the pointer is underlined and the cursor becomes a hand,
 * but only when the language server can actually resolve it.
 */
const RESERVED = new Set(['abstract', 'assert', 'async', 'await', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'export', 'extends', 'false', 'final', 'finally', 'float', 'for', 'function', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'let', 'long', 'native', 'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'short', 'static', 'strictfp', 'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient', 'true', 'try', 'typeof', 'var', 'void', 'volatile', 'while']);
const NOT_A_SYMBOL = /Comment|String|Template|Number|Integer|Float|Boolean|Null|Escape/;

type Span = { from: number; to: number };
const setLink = StateEffect.define<Span | null>();
const links = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    if (transaction.docChanged) value = Decoration.none;
    for (const effect of transaction.effects) if (effect.is(setLink)) {
      value = effect.value ? Decoration.set([Decoration.mark({ class: 'cm-ctrl-link' }).range(effect.value.from, effect.value.to)]) : Decoration.none;
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field)
});

/**
 * `known` answers instantly from data the editor already has (true/false), or returns undefined when it has none;
 * only then is `resolves` (a round trip to the language server) used.
 */
export function ctrlLink(resolves: (from: number, signal: AbortSignal) => Promise<boolean>, known?: (state: EditorState, from: number, to: number) => boolean | undefined) {
  return [links, ViewPlugin.fromClass(class {
    held = false;
    x = 0;
    y = 0;
    shown: Span | null = null;
    probing: Span | null = null;
    timer?: ReturnType<typeof setTimeout>;
    pending?: AbortController;
    cache = new Map<string, boolean>();
    constructor(readonly view: EditorView) {}

    update(update: ViewUpdate) {
      if (update.docChanged) { this.cache.clear(); this.shown = null; this.probing = null; this.pending?.abort(); }
    }

    clear() {
      clearTimeout(this.timer);
      this.pending?.abort();
      this.probing = null;
      if (this.shown) { this.shown = null; this.view.dispatch({ effects: setLink.of(null) }); }
    }

    show(span: Span) {
      this.shown = span;
      this.view.dispatch({ effects: setLink.of(span) });
    }

    refresh() {
      const at = this.view.posAtCoords({ x: this.x, y: this.y });
      const word = at === null ? null : this.view.state.wordAt(at);
      if (!word || word.empty) return this.clear();
      const name = this.view.state.sliceDoc(word.from, word.to);
      if (!/^[A-Za-z_$][\w$]*$/.test(name) || RESERVED.has(name) || NOT_A_SYMBOL.test(syntaxTree(this.view.state).resolveInner(word.from, 1).name)) return this.clear();
      const span = { from: word.from, to: word.to };
      if (this.shown?.from === span.from || this.probing?.from === span.from) return;
      this.clear();
      const instant = known?.(this.view.state, span.from, span.to);
      if (instant !== undefined) { if (instant) this.show(span); return; }
      const key = `${span.from}`;
      const cached = this.cache.get(key);
      if (cached !== undefined) { if (cached) this.show(span); return; }
      this.probing = span;
      this.timer = setTimeout(() => {
        const controller = this.pending = new AbortController();
        void resolves(span.from, controller.signal).catch(() => false).then((ok) => {
          if (controller.signal.aborted) return;
          this.cache.set(key, ok);
          if (ok && this.held && this.probing?.from === span.from) { this.probing = null; this.show(span); }
        });
      }, 90);
    }

    destroy() { clearTimeout(this.timer); this.pending?.abort(); }
  }, {
    eventHandlers: {
      keydown(event) { if (event.key === 'Control' || event.key === 'Meta') { this.held = true; if (this.x || this.y) this.refresh(); } },
      keyup(event) { if (event.key === 'Control' || event.key === 'Meta') { this.held = false; this.clear(); } },
      mousemove(event) {
        this.x = event.clientX; this.y = event.clientY;
        this.held = event.ctrlKey || event.metaKey;
        if (this.held) this.refresh(); else if (this.shown || this.probing) this.clear();
      },
      mousedown() { this.clear(); },
      mouseleave() { this.clear(); },
      blur() { this.held = false; this.clear(); }
    }
  })];
}
