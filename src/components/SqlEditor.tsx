import { acceptCompletion, autocompletion, type CompletionContext, type CompletionResult, completionStatus } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { PostgreSQL, keywordCompletionSource, sql } from '@codemirror/lang-sql';
import { HighlightStyle, bracketMatching, syntaxHighlighting } from '@codemirror/language';
import { EditorState, StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { useEffect, useRef, useState } from 'react';
import { completionsAt } from '../lib/completion';
import { hintSinks, registerEditor, savedEditorStates } from '../state/editorRegistry';
import { type QueryTab, useApp } from '../state/store';

const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#7a2e8a', fontWeight: '600' },
  { tag: [tags.string, tags.special(tags.string)], color: '#8a4b00' },
  { tag: tags.number, color: '#0b5f56' },
  { tag: [tags.bool, tags.null], color: '#7a2e8a', fontWeight: '600' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: '#697672', fontStyle: 'italic' },
  { tag: tags.typeName, color: '#7a2e8a' },
]);

const setErrorMark = StateEffect.define<number | null>();

function markEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && /[A-Za-z0-9_$"]/.test(text[end]!)) end++;
  return end > from ? end : Math.min(from + 1, text.length);
}

const errorMarks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const effect of tr.effects) {
      if (!effect.is(setErrorMark)) continue;
      if (effect.value === null) return Decoration.none;
      const text = tr.state.doc.toString();
      const from = Math.max(0, Math.min(effect.value, Math.max(0, text.length - 1)));
      const to = markEnd(text, from);
      return to > from ? Decoration.set([Decoration.mark({ class: 'cm-error-mark' }).range(from, to)]) : Decoration.none;
    }
    return tr.docChanged ? Decoration.none : marks;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function keywordsExceptAfterDot() {
  const keywords = keywordCompletionSource(PostgreSQL, false);
  return (context: CompletionContext) => {
    const word = context.matchBefore(/[\w$\u0080-\uffff]*/);
    const from = word ? word.from : context.pos;
    return from > 0 && context.state.sliceDoc(from - 1, from) === '.' ? null : keywords(context);
  };
}

function catalogSource(tabId: string) {
  return (context: CompletionContext): CompletionResult | null => {
    const catalog = useApp.getState().active?.catalog ?? null;
    const result = completionsAt(context.state.doc.toString(), context.pos, catalog, context.explicit);
    hintSinks.get(tabId)?.(result ? result.hint : null);
    if (!result) return null;
    return {
      from: result.from,
      options: result.options.map((o) => ({ label: o.label, apply: o.apply, detail: o.detail, type: o.type, boost: o.boost })),
      validFor: /^[\w$\u0080-￿]*$/,
    };
  };
}

function createState(tab: QueryTab): EditorState {
  const run = (mode: 'statement' | 'all') => () => {
    void useApp.getState().runFromEditor(tab.id, mode);
    return true;
  };
  return EditorState.create({
    doc: tab.sql,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      history(),
      drawSelection(),
      bracketMatching(),
      sql({ dialect: PostgreSQL, upperCaseKeywords: false }),
      syntaxHighlighting(highlight),
      autocompletion({
        override: [catalogSource(tab.id), keywordsExceptAfterDot()],
        icons: false,
        closeOnBlur: true,
        maxRenderedOptions: 60,
      }),
      errorMarks,
      keymap.of([
        { key: 'Mod-Enter', run: run('statement') },
        { key: 'Mod-Shift-Enter', run: run('all') },
        { key: 'Mod-.', run: () => { void useApp.getState().cancelRun(tab.id); return true; } },
        { key: 'Tab', run: acceptCompletion },
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) useApp.getState().setSql(tab.id, update.state.doc.toString());
        if (completionStatus(update.state) === null) hintSinks.get(tab.id)?.(null);
      }),
      EditorView.contentAttributes.of({ 'aria-label': 'SQL editor', spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' }),
      EditorView.theme({
        '&': { height: '100%' },
        '.cm-scroller': { overflow: 'auto' },
        '.cm-content': { padding: '14px 0' },
        '.cm-line': { padding: '0 16px 0 8px' },
        '.cm-tooltip.cm-tooltip-autocomplete': { padding: '4px', border: '1px solid #b7c2bf', borderRadius: '8px', background: '#fff', boxShadow: '0 8px 20px rgba(23, 33, 31, 0.16)' },
        '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: 'inherit', fontSize: '12px', lineHeight: '18px', maxHeight: '14em' },
        '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { display: 'flex', justifyContent: 'space-between', gap: '16px', padding: '6px 10px', borderRadius: '6px', color: '#17211f' },
        '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': { background: '#cfe3e0', color: '#17211f', fontWeight: '600' },
        '.cm-tooltip-autocomplete .cm-completionDetail': { marginLeft: 'auto', color: '#53605d', fontStyle: 'normal', fontWeight: '400' },
        '.cm-tooltip-autocomplete .cm-completionMatchedText': { textDecoration: 'none', color: '#0b5f56' },
      }),
    ],
  });
}

export function SqlEditor({ tab }: { tab: QueryTab }) {
  const host = useRef<HTMLDivElement>(null);
  const [hint, setHint] = useState<string | null>(null);

  useEffect(() => {
    const parent = host.current;
    if (!parent) return;
    hintSinks.set(tab.id, setHint);
    const saved = savedEditorStates.get(tab.id) as EditorState | undefined;
    const current = useApp.getState().tabs.find((t) => t.id === tab.id);
    const state = saved && current?.kind === 'query' && saved.doc.toString() === current.sql ? saved : createState(tab);
    const view = new EditorView({ state, parent });
    view.focus();

    const unregister = registerEditor(tab.id, {
      getText: () => view.state.doc.toString(),
      getSelection: () => {
        const { from, to } = view.state.selection.main;
        return from === to ? null : { text: view.state.sliceDoc(from, to), from };
      },
      getCaret: () => view.state.selection.main.head,
      insertText: (text) => {
        view.dispatch(view.state.replaceSelection(text));
        view.focus();
      },
      showError: (offset) => view.dispatch({ effects: setErrorMark.of(offset) }),
      focus: () => view.focus(),
    });

    return () => {
      unregister();
      savedEditorStates.set(tab.id, view.state);
      view.destroy();
      if (hintSinks.get(tab.id) === setHint) hintSinks.delete(tab.id);
    };
  }, [tab.id]);

  return (
    <div className="editor-pane-inner" style={{ position: 'relative', height: '100%' }}>
      <div ref={host} style={{ height: '100%' }} />
      {hint && <div className="completion-hint" aria-hidden="true">{hint}. Tab to insert</div>}
    </div>
  );
}
