import { javascript } from '@codemirror/lang-javascript';
import { editorTheme } from '../lib/editorTheme';
import { json } from '@codemirror/lang-json';
import { findMarks, jsonSearchEscapes, setFindMarks } from '../lib/searchPanel';
import { variableExtensions } from '../lib/varEditor';
import { Prec } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import CodeMirror from '@uiw/react-codemirror';
import { Plus, Trash2 } from 'lucide-react';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';

import type { KeyValue } from '../lib/api';
import { childPath, type TextMatch } from '../lib/find';
import { cn, kvFromText, kvToText } from '../lib/utils';
import { CopyButton, Highlighted, Toggle } from './ui';
import { useContextVars, VarInput } from './VarInput';

export function useDark(): boolean {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  useEffect(() => {
    const o = new MutationObserver(() => setDark(document.documentElement.classList.contains('dark')));
    o.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => o.disconnect();
  }, []);
  return dark;
}

export function CodeEditor({
  value,
  onChange,
  language = 'json',
  readOnly,
  className,
  placeholder,
  contextId,
  find,
  onFindShortcut,
}: {
  value: string;
  onChange?: (v: string) => void;
  language?: 'json' | 'javascript' | 'text';
  readOnly?: boolean;
  className?: string;
  placeholder?: string;
  /** When set, `${` inserts a variable from this request or folder. */
  contextId?: string;
  /** Matches from an outside find bar. `nav` changes each time the active match should scroll into view. */
  find?: { ranges: TextMatch[]; active: number; nav: number };
  /** When set, Mod-F calls this instead of opening the editor's own search panel. */
  onFindShortcut?: () => void;
}) {
  const vars = useContextVars(contextId);
  const [view, setView] = useState<EditorView | null>(null);
  const shortcut = useRef(onFindShortcut);
  shortcut.current = onFindShortcut;
  const hasShortcut = !!onFindShortcut;
  const extensions = useMemo(() => {
    const ext = [EditorView.lineWrapping, jsonSearchEscapes.of(language === 'json'), findMarks];
    if (language === 'json') ext.push(json());
    if (language === 'javascript') ext.push(javascript());
    if (contextId) ext.push(variableExtensions(vars));
    if (hasShortcut) {
      ext.push(
        Prec.highest(
          keymap.of([
            {
              key: 'Mod-f',
              run: () => {
                shortcut.current?.();
                return true;
              },
            },
          ]),
        ),
      );
    }
    return ext;
  }, [language, contextId, vars, hasShortcut]);

  useEffect(() => {
    if (!view) return;
    const ranges = find?.ranges ?? [];
    const active = find?.active ?? -1;
    const target = ranges[active];
    view.dispatch({
      effects: [
        setFindMarks.of({ ranges, active }),
        ...(target && target.to <= view.state.doc.length ? [EditorView.scrollIntoView(target.from, { y: 'center' })] : []),
      ],
    });
  }, [view, find?.ranges, find?.active, find?.nav, value]);

  return (
    <div className={cn('min-h-0 flex-1 overflow-hidden', className)}>
      <CodeMirror
        onCreateEditor={setView}
        value={value}
        onChange={onChange}
        readOnly={readOnly}
        editable={!readOnly}
        theme={editorTheme}
        extensions={extensions}
        placeholder={placeholder}
        height="100%"
        style={{ height: '100%' }}
        basicSetup={{ foldGutter: true, highlightActiveLine: !readOnly, lineNumbers: true, autocompletion: false }}
      />
    </div>
  );
}

/** "Copy all" plus a Bulk edit switch, shown above key/value tables and the auth form. */
export function BulkBar({
  copyText,
  bulk,
  onBulk,
  hint,
}: {
  copyText: string;
  bulk?: boolean;
  onBulk?: (on: boolean) => void;
  hint?: string;
}) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-b border-app px-2 text-[12px] text-muted">
      {hint && <span className="truncate">{hint}</span>}
      <div className="flex-1" />
      {copyText.trim() && <CopyButton text={copyText} label="Copy all" />}
      {onBulk && <Toggle checked={!!bulk} onChange={onBulk} label="Bulk edit" />}
    </div>
  );
}

/** Text editor for bulk edits. Keeps its own text so typing is not reformatted on each keystroke. */
function BulkText({ text, onText, placeholder }: { text: string; onText: (t: string) => void; placeholder: string }) {
  return <CodeEditor value={text} onChange={onText} language="text" placeholder={placeholder} className="h-72 flex-none" />;
}

/** Bulk-edit view of key/value rows: one `Name: value` per line, `//` for disabled rows. */
function KeyValueBulk({ items, onChange }: { items: KeyValue[]; onChange: (items: KeyValue[]) => void }) {
  const [text, setText] = useState(() => kvToText(items));
  // Rows changed elsewhere (a curl paste, undo): show them, unless they are what this text parses to.
  useEffect(() => {
    setText(t => (kvToText(kvFromText(t, items)) === kvToText(items) ? t : kvToText(items)));
  }, [items]);
  return (
    <BulkText
      text={text}
      onText={t => {
        setText(t);
        onChange(kvFromText(t, items));
      }}
      placeholder={'Content-Type: application/json\nAuthorization: Bearer ${token}\n// X-Disabled: off'}
    />
  );
}

/** Editable list of name/value rows with enable toggles; always keeps one empty row at the end. */
export function KeyValueEditor(props: {
  items: KeyValue[];
  onChange: (items: KeyValue[]) => void;
  contextId?: string;
  namePlaceholder?: string;
  valuePlaceholder?: string;
  readOnlyNames?: boolean;
}) {
  const [bulk, setBulk] = useState(false);
  // Path parameter names come from the URL, so they are copyable but not bulk-editable.
  const canBulk = !props.readOnlyNames;
  return (
    <div className="flex flex-col">
      <BulkBar
        copyText={kvToText(props.items)}
        bulk={bulk}
        onBulk={canBulk ? setBulk : undefined}
        hint={bulk && canBulk ? 'One per line as Name: value. Start a line with // to disable it.' : undefined}
      />
      {bulk && canBulk ? <KeyValueBulk items={props.items} onChange={props.onChange} /> : <KeyValueRows {...props} />}
    </div>
  );
}

function KeyValueRows({
  items,
  onChange,
  contextId,
  namePlaceholder = 'name',
  valuePlaceholder = 'value',
  readOnlyNames,
}: {
  items: KeyValue[];
  onChange: (items: KeyValue[]) => void;
  contextId?: string;
  namePlaceholder?: string;
  valuePlaceholder?: string;
  readOnlyNames?: boolean;
}) {
  const rows = readOnlyNames ? items : [...items, { name: '', value: '' }];
  const update = (i: number, patch: Partial<KeyValue>) => {
    const next = rows.map((r, j) => (j === i ? { ...r, ...patch } : r));
    onChange(next.filter((r, j) => j < next.length - (readOnlyNames ? 0 : 1) || r.name || r.value));
  };
  const remove = (i: number) => onChange(items.filter((_, j) => j !== i));
  return (
    <div className="flex flex-col">
      {rows.map((r, i) => {
        const placeholderRow = !readOnlyNames && i === rows.length - 1;
        return (
          <div key={i} className={cn('group flex items-center gap-1.5 border-b border-app px-2 py-1', r.disabled && 'opacity-50')}>
            <input
              type="checkbox"
              aria-label="Enabled"
              className="accent-[var(--color-accent)]"
              checked={!r.disabled}
              disabled={placeholderRow}
              onChange={e => update(i, { disabled: !e.target.checked })}
            />
            {readOnlyNames ? (
              <div className="w-2/5 truncate px-2 font-mono text-[12.5px]">{r.name}</div>
            ) : (
              <VarInput
                className="w-2/5"
                value={r.name}
                placeholder={namePlaceholder}
                contextId={contextId}
                onChange={v => update(i, { name: v })}
                bare
              />
            )}
            <VarInput
              className="flex-1"
              value={r.value}
              placeholder={valuePlaceholder}
              contextId={contextId}
              onChange={v => update(i, { value: v })}
              bare
            />
            {!placeholderRow && !readOnlyNames && (
              <button
                aria-label="Remove"
                className="invisible rounded p-1 text-muted group-hover:visible hover:text-rose-500"
                onClick={() => remove(i)}
              >
                <Trash2 className="size-3.5" />
              </button>
            )}
            {placeholderRow && <Plus className="mx-1 size-3.5 text-muted opacity-50" />}
          </div>
        );
      })}
    </div>
  );
}

export function Markdown({ children, className }: { children: string; className?: string }) {
  return (
    <div className={cn('md selectable leading-relaxed', className)}>
      <ReactMarkdown
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

// ---- JSON tree viewer

/** Find state for the JSON tree. Indexes in `byPath` are global match indexes. */
export interface JsonFind {
  byPath: Map<string, { key: Array<TextMatch & { i: number }>; value: Array<TextMatch & { i: number }> }>;
  ancestors: Set<string>;
  active: number;
  /** Containers above the active match, with the child index that leads to it. */
  reveal: Map<string, number>;
  /** Changes when the query or the active match changes. */
  nav: number;
}

const JsonFindContext = createContext<JsonFind | null>(null);

function localActive(list: Array<{ i: number }> | undefined, active: number): number {
  return list ? list.findIndex(m => m.i === active) : -1;
}

function JsonNode({
  k,
  v,
  depth,
  path,
  onPath,
  defaultOpen,
}: {
  k: string | null;
  v: unknown;
  depth: number;
  path: string;
  onPath: (p: string) => void;
  defaultOpen: number;
}) {
  const isObj = v !== null && typeof v === 'object';
  const [open, setOpen] = useState(depth < defaultOpen);
  const [limit, setLimit] = useState(200);
  const find = useContext(JsonFindContext);
  const hit = find?.byPath.get(path);
  const mustOpen = !!find?.ancestors.has(path);
  const revealIndex = find?.reveal.get(path);
  useEffect(() => {
    if (mustOpen) setOpen(true);
    if (revealIndex != null && revealIndex >= limit) setLimit(revealIndex + 50);
    // Open again only when the search moves, so a node can still be collapsed by hand.
  }, [find?.nav, mustOpen, revealIndex]);
  const key =
    k !== null ? (
      <button className="text-violet-700 hover:underline dark:text-violet-300" title={`Copy path ${path}`} onClick={() => onPath(path)}>
        <Highlighted text={k} matches={hit?.key} active={localActive(hit?.key, find?.active ?? -1)} scrollKey={find?.nav} />
      </button>
    ) : null;
  if (!isObj) {
    const cls =
      typeof v === 'string'
        ? 'text-emerald-700 dark:text-emerald-400'
        : typeof v === 'number'
          ? 'text-sky-700 dark:text-sky-400'
          : 'text-amber-700 dark:text-amber-400';
    return (
      <div className="pl-4 whitespace-pre-wrap break-all">
        {key}
        {key && <span className="text-muted">: </span>}
        <span className={cls}>
          <Highlighted text={JSON.stringify(v)} matches={hit?.value} active={localActive(hit?.value, find?.active ?? -1)} scrollKey={find?.nav} />
        </span>
      </div>
    );
  }
  const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v as object);
  const [o, c] = Array.isArray(v) ? ['[', ']'] : ['{', '}'];
  return (
    <div className="pl-4">
      <button className="-ml-4 w-4 text-muted" aria-label={open ? 'Collapse' : 'Expand'} onClick={() => setOpen(!open)}>
        {open ? '▾' : '▸'}
      </button>
      {key}
      {key && <span className="text-muted">: </span>}
      <span className="text-muted">{o}</span>
      {!open && (
        <button className="text-muted hover:text-app" onClick={() => setOpen(true)}>
          {' '}
          {entries.length} {Array.isArray(v) ? 'items' : 'keys'} {c}
        </button>
      )}
      {open && (
        <>
          {entries.slice(0, limit).map(([ck, cv]) => (
            <JsonNode
              key={ck}
              k={ck}
              v={cv}
              depth={depth + 1}
              path={childPath(path, ck, Array.isArray(v))}
              onPath={onPath}
              defaultOpen={defaultOpen}
            />
          ))}
          {entries.length > limit && (
            <button className="pl-4 text-accent" onClick={() => setLimit(limit + 500)}>
              Show {Math.min(500, entries.length - limit)} more of {entries.length - limit}…
            </button>
          )}
          <div className="text-muted">{c}</div>
        </>
      )}
    </div>
  );
}

export function JsonTree({
  value,
  onPath,
  defaultOpen = 2,
  find = null,
}: {
  value: unknown;
  onPath: (p: string) => void;
  defaultOpen?: number;
  find?: JsonFind | null;
}) {
  return (
    <JsonFindContext.Provider value={find}>
      <div className="selectable -ml-4 font-mono text-[12.5px] leading-[1.6]">
        <JsonNode k={null} v={value} depth={0} path="$" onPath={onPath} defaultOpen={defaultOpen} />
      </div>
    </JsonFindContext.Provider>
  );
}
