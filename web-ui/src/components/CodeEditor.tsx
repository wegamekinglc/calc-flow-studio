import { completeFromList } from '@codemirror/autocomplete';
import { python } from '@codemirror/lang-python';
import { sql } from '@codemirror/lang-sql';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { lintGutter, setDiagnostics } from '@codemirror/lint';
import { Annotation, Compartment, EditorState, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { basicSetup } from 'codemirror';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { api } from '../api/client';

type CodeLanguage = 'python' | 'sql';

interface CodeDiagnostic {
  message: string;
  line?: number;
  column?: number;
}

interface CodeEditorProps {
  language: CodeLanguage;
  label: string;
  value: string;
  onChange: (text: string) => void;
  disabled?: boolean;
  completions?: readonly string[];
}

const EMPTY_COMPLETIONS: readonly string[] = [];
const EMPTY_DIAGNOSTICS: readonly CodeDiagnostic[] = [];
const languageConfig = new Compartment();
const editingConfig = new Compartment();
const externalUpdate = Annotation.define<boolean>();

const highlighting = syntaxHighlighting(HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword], color: '#d3b3ff' },
  { tag: [tags.string, tags.special(tags.string)], color: '#f5ca89' },
  { tag: [tags.number, tags.bool, tags.null], color: '#ffa781' },
  { tag: [tags.function(tags.variableName), tags.definition(tags.variableName)], color: '#88d7ff' },
  { tag: tags.comment, color: '#a9bdb5', fontStyle: 'italic' },
]));

const editorTheme = EditorView.theme({
  '&': { backgroundColor: '#081612', color: '#e7f3ed' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#b9f2df' },
  '.cm-gutters': { color: '#93aca2', backgroundColor: '#0c1c17', borderRight: '1px solid #263e35' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: '#18342a' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: '#255244' },
  '.cm-tooltip': { backgroundColor: '#132923', color: '#e7f3ed', borderColor: '#3e6657' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: '#2d6251' },
}, { dark: true });

const extensionsFor = (language: CodeLanguage, completions: readonly string[]) => {
  const support = language === 'python' ? python() : sql({ upperCaseKeywords: true });
  return [support, support.language.data.of({ autocomplete: completeFromList(completions) })];
};

const editingExtensions = (disabled: boolean) => [
  EditorState.readOnly.of(disabled),
  EditorView.editable.of(!disabled),
];

export function CodeEditor({
  language, label, value, onChange, disabled = false, completions = EMPTY_COMPLETIONS,
}: CodeEditorProps) {
  const container = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const latest = useRef({ value, onChange });
  const [checked, setChecked] = useState<{
    language: CodeLanguage;
    source: string;
    diagnostics: readonly CodeDiagnostic[];
  } | null>(null);
  const diagnostics = checked?.language === language && checked.source === value
    ? checked.diagnostics : EMPTY_DIAGNOSTICS;

  useLayoutEffect(() => {
    latest.current = { value, onChange };
  }, [value, onChange]);

  useLayoutEffect(() => {
    if (!container.current) return;
    const view = new EditorView({
      doc: latest.current.value,
      parent: container.current,
      extensions: [
        basicSetup,
        highlighting,
        editorTheme,
        lintGutter(),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ 'aria-label': label }),
        languageConfig.of([]),
        editingConfig.of([]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.transactions.some((tx) => tx.annotation(externalUpdate))) {
            latest.current.onChange(update.state.doc.toString());
          }
        }),
      ],
    });
    editor.current = view;
    return () => {
      editor.current = null;
      view.destroy();
    };
  }, [label]);

  useLayoutEffect(() => {
    editor.current?.dispatch({ effects: languageConfig.reconfigure(extensionsFor(language, completions)) });
  }, [label, language, completions]);

  useLayoutEffect(() => {
    editor.current?.dispatch({ effects: editingConfig.reconfigure(editingExtensions(disabled)) });
  }, [label, disabled]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view || view.state.doc.toString() === value) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
      annotations: [externalUpdate.of(true), Transaction.addToHistory.of(false)],
    });
  }, [label, value]);

  useEffect(() => {
    if (!value.trim()) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api.codeDiagnostics(language, value, controller.signal).then((result) => {
        if (!controller.signal.aborted) setChecked({ language, source: value, diagnostics: result.diagnostics });
      }).catch(() => {
        // Validate and Run still report server errors when live checking is unavailable.
      });
    }, 350);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [language, value]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view) return;
    const { doc } = view.state;
    view.dispatch(setDiagnostics(view.state, diagnostics.map(({ message, line, column }) => {
      const row = doc.line(Math.min(Math.max(line ?? 1, 1), doc.lines));
      const from = Math.min(row.from + Math.max((column ?? 1) - 1, 0), row.to);
      return { from, to: Math.min(from + 1, doc.length), severity: 'error', message };
    })));
  }, [label, diagnostics]);

  return (
    <div className="code-editor">
      <div className="code-editor-label">{label}</div>
      <div className="code-editor-frame" ref={container} />
      {diagnostics.length > 0 && (
        <ul className="code-diagnostics" aria-label={`${label} syntax errors`} aria-live="polite">
          {diagnostics.map(({ line, column, message }, index) => (
            <li key={`${line}-${column}-${index}`}>
              {line === undefined ? message : `Line ${line}${column === undefined ? '' : `, column ${column}`} · ${message}`}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
