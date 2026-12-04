import { AlertTriangle, CheckCircle2, CircleSlash, Download, History, Search, Send, Trash2, XCircle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { CodeEditor, type JsonFind, JsonTree } from '../components/editors';
import { Button, CopyButton, Empty, Highlighted, IconButton, Kbd, Select, Tabs, useToast } from '../components/ui';
import { api, errorText, type BodyPage, type ResponseSummary, type ResponseView } from '../lib/api';
import {
  buildMatcher,
  clampIndex,
  FIND_LIMIT,
  findAll,
  findInRows,
  findPattern,
  handoff,
  type JsonMatch,
  jsonMatches,
  nextIndex,
  prevIndex,
  revealChain,
  type TextMatch,
  utf8Length,
} from '../lib/find';
import {
  bodyWindowLabel,
  cn,
  formatBytes,
  formatMs,
  htmlExcerpt,
  jsonTreeOpenDepth,
  modKey,
  presentError,
  prettyJson,
  responseExcerpt,
  responseJson,
  statusTone,
  timeAgo,
  truncatedResponseNote,
} from '../lib/utils';
import { ResponseFindBar, useResponseFind } from './ResponseFind';

/** Window event the command palette sends to open the response find bar. */
export const FIND_IN_RESPONSE_EVENT = 'ls:find-response';

function authNoteFor(response: ResponseView): string | null {
  return response.statusCode === 401
    ? 'Authorization failed. Check the Auth tab and the token or API key in the active environment.'
    : response.statusCode === 403
      ? 'The server refused this request. The credentials may not be allowed to do this.'
      : null;
}

type PreviewMode = 'page' | 'image' | 'json' | 'html' | 'excerpt' | 'auth' | 'text' | 'empty';

/** What the Preview tab shows. The renderer and the find bar both read this. */
function previewModeOf(response: ResponseView, json: unknown, page: string | null, bodyPage: BodyPage | null): PreviewMode {
  if (bodyPage) return 'page';
  if (response.bodyImage) return 'image';
  if (json !== undefined) return 'json';
  if (page) return 'html';
  if (response.bodyTruncated && response.bodyText) return 'excerpt';
  if (!response.bodyText) return 'empty';
  return authNoteFor(response) && response.bodyText.length > 400 ? 'auth' : 'text';
}

/**
 * What the find bar searches in the current tab. `window` says where a text sits in the
 * full body: 'page' is the loaded page, 'prefix' starts at byte 0, null is not part of the body.
 */
type FindTarget =
  | { kind: 'none'; reason: string }
  | { kind: 'text'; text: string; json: boolean; window: 'page' | 'prefix' | null }
  | { kind: 'rows'; rows: string[] }
  | { kind: 'json' }
  | { kind: 'console' };

interface FindResult {
  total: number;
  error: string | null;
  text?: TextMatch[];
  rows?: { perRow: TextMatch[][]; offsets: number[] };
  json?: { matches: JsonMatch[]; ancestors: Set<string> };
}

const noResult: FindResult = { total: 0, error: null };

/** Highlighted props for row `r` of a `findInRows` result. */
function rowFind(rows: FindResult['rows'], r: number, active: number) {
  if (!rows) return {};
  return { matches: rows.perRow[r], active: active - rows.offsets[r] };
}

export function ResponsePane({
  requestId,
  response,
  sending,
  restoring = false,
  onSelect,
}: {
  requestId: string;
  response: ResponseView | null;
  sending: boolean;
  restoring?: boolean;
  onSelect: (r: ResponseView | null) => void;
}) {
  const toast = useToast();
  const [tab, setTab] = useState('preview');
  const [history, setHistory] = useState<ResponseSummary[]>([]);
  const [downloadPath, setDownloadPath] = useState<string | null>(null);
  const [bodyPage, setBodyPage] = useState<BodyPage | null>(null);
  const [bodyAction, setBodyAction] = useState<'save' | 'open' | 'copy' | null>(null);
  const find = useResponseFind();
  const paneRef = useRef<HTMLDivElement>(null);
  const [consoleTotal, setConsoleTotal] = useState(0);
  const [searchingFull, setSearchingFull] = useState(false);
  const [fullMiss, setFullMiss] = useState(false);
  const [fullAvailable, setFullAvailable] = useState(true);

  useEffect(() => {
    api.responseList(requestId).then(setHistory).catch(() => setHistory([]));
  }, [requestId, response?.id]);

  const { go: findGo, openAndFocus } = find;
  useEffect(() => {
    setDownloadPath(null);
    setBodyPage(null);
    findGo(0);
  }, [response?.id, findGo]);

  useEffect(() => {
    const onFind = () => openAndFocus();
    window.addEventListener(FIND_IN_RESPONSE_EVENT, onFind);
    return () => window.removeEventListener(FIND_IN_RESPONSE_EVENT, onFind);
  }, [openAndFocus]);

  // The read-only Raw editor cancels mouse-down, so a click there focuses nothing. Mod-F
  // with nothing focused still opens the bar when the last click was in this pane.
  useEffect(() => {
    let lastClickInside = false;
    const onDown = (e: MouseEvent) => {
      lastClickInside = !!paneRef.current?.contains(e.target as Node);
    };
    const onKey = (e: KeyboardEvent) => {
      const nothingFocused = !document.activeElement || document.activeElement === document.body;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'f' && !e.defaultPrevented && nothingFocused && lastClickInside) {
        e.preventDefault();
        openAndFocus();
      }
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [openAndFocus]);

  const json = useMemo(
    () => (response ? responseJson(response.bodyText, response.contentType, response.bodyTruncated) : undefined),
    [response],
  );
  const htmlPage = useMemo(() => (response ? htmlExcerpt(response.bodyText, response.contentType) : null), [response]);
  /** The Raw editor text. The matcher reads the same string so its indexes are editor positions. */
  const rawText = useMemo(() => (response ? (json !== undefined && prettyJson(response.bodyText)) || response.bodyText : ''), [response, json]);
  const previewMode = response ? previewModeOf(response, json, htmlPage, bodyPage) : 'empty';
  const cookies = useMemo(() => (response?.headers ?? []).filter(h => h.name.toLowerCase() === 'set-cookie'), [response]);

  const target = useMemo<FindTarget>(() => {
    if (!response) return { kind: 'none', reason: '' };
    switch (tab) {
      case 'preview':
        switch (previewMode) {
          case 'page':
            return { kind: 'text', text: bodyPage!.text, json: false, window: 'page' };
          case 'image':
            return { kind: 'none', reason: "Search isn't available for images" };
          case 'json':
            return { kind: 'json' };
          case 'html':
            return { kind: 'text', text: htmlPage!, json: false, window: null };
          case 'excerpt':
            return { kind: 'text', text: responseExcerpt(response.bodyText), json: false, window: 'prefix' };
          case 'auth':
            return { kind: 'text', text: presentError(response.bodyText, 400), json: false, window: null };
          case 'text':
            return { kind: 'text', text: response.bodyText, json: false, window: null };
          default:
            return { kind: 'text', text: '', json: false, window: null };
        }
      case 'raw':
        if (bodyPage) return { kind: 'text', text: bodyPage.text, json: false, window: 'page' };
        if (response.bodyTruncated) return { kind: 'text', text: response.bodyText, json: false, window: 'prefix' };
        return { kind: 'text', text: rawText, json: json !== undefined, window: null };
      case 'headers':
        return { kind: 'rows', rows: response.headers.flatMap(h => [h.name, h.value]) };
      case 'cookies':
        return { kind: 'rows', rows: cookies.map(c => c.value) };
      case 'timeline':
        return { kind: 'rows', rows: response.timeline.map(t => t.text) };
      case 'console':
        return { kind: 'console' };
      default:
        return { kind: 'none', reason: "Search isn't available in this tab" };
    }
  }, [response, tab, previewMode, bodyPage, htmlPage, rawText, json, cookies]);

  const jsonEscapes = target.kind === 'json' || (target.kind === 'text' && target.json);
  const matcher = useMemo(
    () => (find.open && target.kind !== 'none' ? buildMatcher(find.debounced, jsonEscapes) : null),
    [find.open, find.debounced, jsonEscapes, target.kind],
  );
  const re = matcher instanceof RegExp ? matcher : null;

  const result = useMemo<FindResult>(() => {
    if (matcher && !(matcher instanceof RegExp)) return { ...noResult, error: matcher.error };
    if (!re) return noResult;
    switch (target.kind) {
      case 'text': {
        const text = findAll(re, target.text);
        return { total: text.length, error: null, text };
      }
      case 'rows': {
        const { perRow, offsets, total } = findInRows(re, target.rows);
        return { total, error: null, rows: { perRow, offsets } };
      }
      case 'json': {
        const found = jsonMatches(json, re);
        return { total: found.matches.length, error: null, json: found };
      }
      default:
        return noResult;
    }
  }, [matcher, re, target, json]);

  const total = target.kind === 'console' ? consoleTotal : result.total;
  const capped = total >= FIND_LIMIT;
  const partial = !!response && target.kind === 'text' && target.window !== null && !!(bodyPage || response.bodyTruncated) && !response.bodyMissing;

  const { active: findActive, setActive: setFindActive } = find;
  useEffect(() => {
    const clamped = clampIndex(findActive, total);
    if (clamped !== findActive) setFindActive(clamped);
  }, [total, findActive, setFindActive]);

  useEffect(() => setFullMiss(false), [find.debounced, find.active, tab]);

  const jsonFind = useMemo<JsonFind | null>(() => {
    if (!result.json) return null;
    const byPath: JsonFind['byPath'] = new Map();
    result.json.matches.forEach((m, i) => {
      let entry = byPath.get(m.path);
      if (!entry) byPath.set(m.path, (entry = { key: [], value: [] }));
      entry[m.part].push({ from: m.from, to: m.to, i });
    });
    const activeMatch = result.json.matches[find.active];
    return {
      byPath,
      ancestors: result.json.ancestors,
      active: find.active,
      reveal: activeMatch ? revealChain(json, activeMatch.path) : new Map(),
      nav: find.nav,
    };
  }, [result.json, find.active, find.nav, json]);

  const editorFind = useMemo(
    () => (target.kind === 'text' && !partial && tab === 'raw' ? { ranges: result.text ?? [], active: find.active, nav: find.nav } : undefined),
    [target.kind, partial, tab, result.text, find.active, find.nav],
  );

  const closeFind = useCallback(() => {
    find.setOpen(false);
    paneRef.current?.focus({ preventScroll: true });
  }, [find]);

  if (sending && !response) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-muted">
        <span className="size-2 animate-ping rounded-full bg-accent" /> Sending…
      </div>
    );
  }
  if (!response) {
    if (restoring) {
      return <Empty icon={<History className="size-8" />} title="Loading saved response…" />;
    }
    return (
      <Empty icon={<Send className="size-8" />} title="No response yet">
        Press <Kbd>{modKey()}</Kbd> <Kbd>Enter</Kbd> or click Send. Responses are kept in history for this request.
      </Empty>
    );
  }

  const headerCount = response.headers.length;
  const tests = response.testResults ?? [];
  const failedTests = tests.filter(t => !t.passed && !t.skipped).length;
  const consoleLines = response.console ?? [];
  const note = response.bodyTruncated ? truncatedResponseNote(response.bytes, response.contentType, Boolean(response.bodyImage)) : null;
  const authNote = authNoteFor(response);
  const searchable = tab !== 'timing' && tab !== 'tests';
  const textFind = { matches: result.text, active: find.active, scrollKey: find.nav };
  /** The text a Preview text view or the Raw <pre> shows: the same string the find bar searched. */
  const shownText = target.kind === 'text' ? target.text : '';

  const runBody = async (action: 'save' | 'open' | 'copy') => {
    if (bodyAction) return;
    setBodyAction(action);
    try {
      if (action === 'save') {
        const path = await api.responseSave(response.id);
        setDownloadPath(path);
        toast(`Downloaded to ${path}`, 'success');
      } else if (action === 'open') {
        if (response.contentType.startsWith('image/')) {
          const path = await api.responseOpen(response.id);
          if (path !== (response.bodyPath || '')) setDownloadPath(path);
          toast('Opened the full response', 'success');
        } else {
          await loadPage(0);
        }
      } else {
        const text = await api.responseCopyText(response.id);
        await navigator.clipboard.writeText(text);
        toast('Copied the full response', 'success');
      }
    } catch (err) {
      toast(errorText(err), 'error');
    } finally {
      setBodyAction(null);
    }
  };

  const loadPage = async (offset: number): Promise<BodyPage> => {
    const next = await api.responseSlice(response.id, offset);
    setBodyPage(next);
    setTab('raw');
    return next;
  };

  /** Load the page at `offset` in Raw. Null when another body action is running or the load failed. */
  const seekPage = async (offset: number): Promise<BodyPage | null> => {
    if (bodyAction) return null;
    setBodyAction('open');
    try {
      return await loadPage(offset);
    } catch (err) {
      toast(errorText(err), 'error');
      return null;
    } finally {
      setBodyAction(null);
    }
  };

  /** Find the next (or previous) match in the full body, load its page in Raw and make it active. */
  const searchFull = async (backwards: boolean) => {
    if (target.kind !== 'text' || target.window === null || searchingFull || bodyAction) return;
    const pattern = findPattern(find.debounced, false);
    if (!pattern) return;
    // Without a loaded page the shown text is a lossy decode of the body's start, so an
    // invalid byte there can push this start a few bytes late. A loaded page is exact.
    const from = backwards ? (bodyPage?.offset ?? 0) : bodyPage ? bodyPage.nextOffset : utf8Length(target.text);
    setSearchingFull(true);
    try {
      const hit = await api.responseFind(response.id, pattern, find.debounced.caseSensitive, from, backwards);
      if (!hit) {
        toast('No more matches in the full response');
        setFullMiss(true);
        return;
      }
      const page = await seekPage(hit.pageOffset);
      if (!page || !re) return;
      find.go(Math.max(0, handoff(findAll(re, page.text), hit.charIndex)));
    } catch (err) {
      const message = errorText(err);
      if (/response_find.*not found|unknown command/i.test(message)) setFullAvailable(false);
      toast(message, 'error');
    } finally {
      setSearchingFull(false);
    }
  };

  const fullSearch = partial && fullAvailable;
  const step = (dir: 1 | -1) => {
    const next = (dir === 1 ? nextIndex : prevIndex)(find.active, total, fullSearch);
    if (next === 'handoff') void searchFull(dir === -1);
    else find.go(next);
  };

  return (
    <div
      ref={paneRef}
      tabIndex={-1}
      className={cn('flex h-full min-h-0 min-w-0 flex-col outline-none', sending && 'opacity-60')}
      onMouseDown={e => {
        if (!(e.target as Element).closest('button,input,textarea,select,[contenteditable]')) paneRef.current?.focus({ preventScroll: true });
      }}
      onKeyDown={e => {
        if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'f') {
          e.preventDefault();
          find.openAndFocus();
        }
      }}
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-app px-3">
        {response.error ? (
          <span className={cn('shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[12px] font-semibold', statusTone(0))}>Error</span>
        ) : (
          <span className={cn('shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[12px] font-semibold', statusTone(response.statusCode))}>
            {response.statusCode} {response.statusMessage}
          </span>
        )}
        {!response.error && (
          <>
            <span className="shrink-0 whitespace-nowrap text-[12px] text-muted" title="Total time">
              {formatMs(response.timings.totalMs)}
            </span>
            <span className="shrink-0 whitespace-nowrap text-[12px] text-muted">{formatBytes(response.bytes)}</span>
          </>
        )}
        {tests.length > 0 && (
          <button
            onClick={() => setTab('tests')}
            className={cn(
              'shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[12px] font-medium',
              failedTests ? 'bg-rose-500/15 text-rose-700 dark:text-rose-400' : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400',
            )}
          >
            {failedTests ? `${failedTests}/${tests.length} tests failed` : `${tests.length} tests passed`}
          </button>
        )}
        <div className="flex-1" />
        {(response.bytes > 0 || !!response.bodyText) && !response.bodyMissing && (
          <Button size="sm" variant="secondary" loading={bodyAction === 'save'} onClick={() => runBody('save')}>
            <Download className="size-3.5" /> Download
          </Button>
        )}
        <History className="size-3.5 shrink-0 text-muted" />
        <Select
          aria-label="Response history"
          className="h-7 min-w-0 max-w-56 text-[12px]"
          value={response.id}
          onChange={e => api.responseGet(e.target.value).then(onSelect)}
        >
          {history.map(h => (
            <option key={h.id} value={h.id}>
              {h.error ? 'Error' : h.statusCode} · {formatMs(h.totalMs)} · {timeAgo(h.created)}
            </option>
          ))}
        </Select>
        <IconButton
          label="Clear history"
          onClick={async () => {
            await api.responseClear(requestId);
            onSelect(null);
            toast('History cleared');
          }}
        >
          <Trash2 className="size-3.5" />
        </IconButton>
      </div>

      {response.error ? (
        <div className="mx-3 mt-3 shrink-0 rounded-lg border border-rose-500/30 bg-rose-500/5 p-3">
          <div className="mb-1 flex items-center gap-2 font-semibold text-rose-700 dark:text-rose-400">
            <AlertTriangle className="size-4" /> Request failed
          </div>
          <div className="selectable max-h-36 overflow-auto font-mono text-[12.5px] break-words whitespace-pre-wrap">{presentError(response.error, 800)}</div>
          <div className="mt-2 text-[12.5px] text-muted">
            {response.error.includes('unresolved variable')
              ? 'Define the variable in an environment (⌘E) or a parent folder, or fix the name.'
              : response.error.includes('timed out')
                ? 'Increase the timeout in Settings or check that the server is reachable.'
                : /\b401\b|unauthorized/i.test(response.error)
                  ? 'Authorization was rejected. Check the Auth tab and the active environment.'
                  : /\b403\b|forbidden/i.test(response.error)
                    ? 'The server refused this request.'
                    : 'Check the URL, network connection and TLS settings. The Timeline tab shows what was sent.'}
          </div>
        </div>
      ) : authNote ? (
        <div className="mx-3 mt-3 shrink-0 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[12.5px] text-amber-800 dark:text-amber-200">
          {response.statusCode} {response.statusMessage}. {authNote}
        </div>
      ) : null}

      {(note || response.bodyMissing) && (
        <FullBodyBar
          response={response}
          note={note}
          page={bodyPage}
          downloadPath={downloadPath}
          busy={bodyAction}
          onDownload={() => runBody('save')}
          onOpen={() => runBody('open')}
          onSeek={offset => void seekPage(offset)}
          onCopy={() => runBody('copy')}
        />
      )}

      {response.scriptError && !response.error && (
        <div className="mx-3 mt-3 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[12.5px]">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" />
          <div>
            <div className="font-semibold">After-response script failed</div>
            <div className="selectable font-mono">{response.scriptError}</div>
          </div>
        </div>
      )}
      <Tabs
        value={tab}
        onChange={id => {
          setTab(id);
          find.go(0);
        }}
        tabs={[
          { id: 'preview', label: 'Preview' },
          { id: 'raw', label: 'Raw' },
          { id: 'headers', label: 'Headers', count: headerCount },
          { id: 'cookies', label: 'Cookies', count: cookies.length },
          { id: 'tests', label: 'Tests', count: tests.length },
          { id: 'console', label: 'Console', count: consoleLines.length },
          { id: 'timeline', label: 'Timeline' },
          { id: 'timing', label: 'Timing' },
        ]}
        right={
          <>
            {searchable && (
              <IconButton label={`Find (${modKey()} F)`} onClick={find.openAndFocus}>
                <Search className="size-3.5" />
              </IconButton>
            )}
            {(tab === 'raw' || tab === 'preview') && (
              <CopyButton text={bodyPage?.text ?? response.bodyText} label={response.bodyTruncated ? 'Copy shown text' : 'Copy body'} />
            )}
          </>
        }
      />
      {find.open && (
        <ResponseFindBar
          find={find}
          total={total}
          capped={capped}
          partial={partial}
          error={result.error}
          noMatch={fullMiss || (!!find.debounced.text && !result.error && total === 0)}
          disabled={target.kind === 'none' ? target.reason || "Search isn't available in this tab" : undefined}
          searchingFull={searchingFull}
          onNext={() => step(1)}
          onPrev={() => step(-1)}
          onFullNext={fullSearch ? () => void searchFull(false) : undefined}
          onFullPrev={fullSearch ? () => void searchFull(true) : undefined}
          onClose={closeFind}
        />
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        {tab === 'preview' &&
          (previewMode === 'page' ? (
            <pre className="selectable p-3 font-mono text-[12.5px] break-all whitespace-pre-wrap">
              <Highlighted text={shownText} {...textFind} />
            </pre>
          ) : previewMode === 'image' ? (
            <div className="p-4">
              <img alt="Response" className="max-w-full" src={`data:${response.contentType};base64,${response.bodyImage}`} />
            </div>
          ) : previewMode === 'json' ? (
            <div className="p-3">
              <JsonTree
                value={json}
                defaultOpen={jsonTreeOpenDepth(response.bodyText.length)}
                find={jsonFind}
                onPath={p => {
                  navigator.clipboard?.writeText(p);
                  toast(`Copied ${p}`);
                }}
              />
            </div>
          ) : previewMode === 'html' ? (
            <div className="max-w-xl p-4">
              <p className="text-[13px] break-words">
                <Highlighted text={shownText} {...textFind} />
              </p>
              <p className="mt-2 text-[12.5px] text-muted">This is an HTML page. The full source is in the Raw tab.</p>
            </div>
          ) : previewMode === 'excerpt' ? (
            <pre className="selectable p-3 font-mono text-[12.5px] break-all whitespace-pre-wrap">
              <Highlighted text={shownText} {...textFind} />
            </pre>
          ) : previewMode === 'auth' ? (
            <div className="max-w-xl p-4">
              <pre className="selectable font-mono text-[12.5px] break-words whitespace-pre-wrap">
                <Highlighted text={shownText} {...textFind} />
              </pre>
              <p className="mt-2 text-[12.5px] text-muted">The full response is in the Raw tab.</p>
            </div>
          ) : previewMode === 'text' ? (
            <pre className="selectable p-3 font-mono text-[12.5px] break-all whitespace-pre-wrap">
              <Highlighted text={shownText} {...textFind} />
            </pre>
          ) : (
            <Empty title={note ? 'Nothing to preview' : 'Empty body'} />
          ))}
        {tab === 'raw' && (
          <div className="flex h-full flex-col">
            {bodyPage || response.bodyTruncated ? (
              <pre className="selectable min-h-0 flex-1 overflow-auto p-3 font-mono text-[12.5px] break-all whitespace-pre-wrap">
                <Highlighted text={shownText} {...textFind} />
              </pre>
            ) : (
              <CodeEditor value={rawText} language={json !== undefined ? 'json' : 'text'} readOnly find={editorFind} onFindShortcut={find.openAndFocus} />
            )}
          </div>
        )}
        {tab === 'headers' && (
          <table className="selectable w-full text-[12.5px]">
            <tbody>
              {response.headers.map((h, i) => (
                <tr key={i} className="border-b border-app align-top">
                  <td className="w-1/3 px-3 py-1.5 font-mono font-medium text-violet-700 dark:text-violet-300">
                    <Highlighted text={h.name} {...rowFind(result.rows, 2 * i, find.active)} scrollKey={find.nav} />
                  </td>
                  <td className="px-3 py-1.5 font-mono break-all">
                    <Highlighted text={h.value} {...rowFind(result.rows, 2 * i + 1, find.active)} scrollKey={find.nav} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {tab === 'cookies' &&
          (cookies.length ? (
            <div className="selectable divide-y divide-[var(--border)] font-mono text-[12.5px]">
              {cookies.map((c, i) => (
                <div key={i} className="px-3 py-2 break-all">
                  <Highlighted text={c.value} {...rowFind(result.rows, i, find.active)} scrollKey={find.nav} />
                </div>
              ))}
            </div>
          ) : (
            <Empty title="No cookies set by this response" />
          ))}
        {tab === 'timeline' && (
          <div className="selectable p-3 font-mono text-[12px] leading-[1.6]">
            {response.timeline.map((t, i) => (
              <div
                key={i}
                className={cn(
                  'break-all whitespace-pre-wrap',
                  t.kind === 'header-out' && 'text-sky-700 dark:text-sky-400',
                  t.kind === 'header-in' && 'text-emerald-700 dark:text-emerald-400',
                  t.kind === 'info' && 'text-muted',
                  t.kind === 'data-out' && 'border-l-2 border-app pl-2 text-muted',
                )}
              >
                {t.kind === 'header-out' ? '> ' : t.kind === 'header-in' ? '< ' : t.kind === 'info' ? '* ' : ''}
                <Highlighted text={t.text} {...rowFind(result.rows, i, find.active)} scrollKey={find.nav} />
              </div>
            ))}
          </div>
        )}
        {tab === 'timing' && <TimingChart response={response} />}
        {tab === 'tests' && <TestsView response={response} />}
        {tab === 'console' && (
          <ConsoleView response={response} query={target.kind === 'console' ? re : null} active={find.active} nav={find.nav} onTotal={setConsoleTotal} />
        )}
      </div>
    </div>
  );
}

function FullBodyBar({
  response,
  note,
  page,
  downloadPath,
  busy,
  onDownload,
  onOpen,
  onSeek,
  onCopy,
}: {
  response: ResponseView;
  note: string | null;
  page: BodyPage | null;
  downloadPath: string | null;
  busy: 'save' | 'open' | 'copy' | null;
  onDownload: () => void;
  onOpen: () => void;
  onSeek: (offset: number) => void;
  onCopy: () => void;
}) {
  const copyable = response.bytes > 0 && response.bytes <= 1024 * 1024;
  const paged = page != null && (page.offset > 0 || page.nextOffset < page.total);
  const atEnd = page != null && page.nextOffset >= page.total;
  const [drag, setDrag] = useState<number | null>(null);
  const slider = drag ?? (page == null ? 0 : atEnd ? page.total : page.offset);
  const label = response.bodyMissing
    ? 'The full response file is missing. Send the request again.'
    : page
      ? bodyWindowLabel(page.offset, page.nextOffset, page.total)
      : note;
  return (
    <div className="shrink-0 border-b border-app px-3 py-2 text-[12.5px]">
      <p className="text-muted">{label}</p>
      {downloadPath && <p className="selectable mt-1 font-mono text-[12px] break-all">Downloaded to {downloadPath}</p>}
      {paged && page && (
        <div className="mt-2">
          <input
            aria-label="Position in the response"
            className="w-full accent-[var(--accent)]"
            type="range"
            min={0}
            max={page.total}
            step={1}
            value={slider}
            disabled={busy != null}
            onChange={e => setDrag(Number(e.target.value))}
            onPointerUp={e => {
              const next = Number((e.target as HTMLInputElement).value);
              setDrag(null);
              onSeek(next);
            }}
            onKeyUp={() => {
              if (drag == null) return;
              const next = drag;
              setDrag(null);
              onSeek(next);
            }}
          />
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            <Button size="sm" variant="ghost" disabled={busy != null || page.offset === 0} onClick={() => onSeek(0)}>
              Start
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy != null || page.offset === 0}
              onClick={() => onSeek(Math.max(0, page.offset - Math.max(1, page.nextOffset - page.offset)))}
            >
              Earlier
            </Button>
            <Button size="sm" variant="ghost" disabled={busy != null || page.nextOffset >= page.total} onClick={() => onSeek(page.nextOffset)}>
              Later
            </Button>
            <Button size="sm" variant="ghost" disabled={busy != null || page.nextOffset >= page.total} onClick={() => onSeek(page.total)}>
              End
            </Button>
          </div>
        </div>
      )}
      {!response.bodyMissing && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Button size="sm" variant="primary" loading={busy === 'save'} onClick={onDownload}>
            <Download className="size-3.5" /> Download
          </Button>
          <Button size="sm" variant="secondary" loading={busy === 'open'} onClick={onOpen}>
            Open
          </Button>
          {copyable && (
            <Button size="sm" variant="ghost" loading={busy === 'copy'} onClick={onCopy}>
              Copy full response
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function TimingChart({ response }: { response: ResponseView }) {
  const t = response.timings;
  const total = Math.max(t.totalMs, 0.001);
  const wait = Math.max(0, t.totalMs - t.ttfbMs - t.downloadMs);
  const rows = [
    { label: 'Client preparation', ms: wait, color: 'bg-zinc-400' },
    { label: 'Connect, TLS & server wait (TTFB)', ms: t.ttfbMs, color: 'bg-accent' },
    { label: 'Content download', ms: t.downloadMs, color: 'bg-emerald-500' },
  ];
  let offset = 0;
  return (
    <div className="flex max-w-3xl flex-col gap-3 p-4">
      {rows.map(r => {
        const left = (offset / total) * 100;
        offset += r.ms;
        return (
          <div key={r.label} className="grid grid-cols-[220px_1fr_80px] items-center gap-3 text-[12.5px]">
            <span className="text-muted">{r.label}</span>
            <div className="relative h-3 rounded bg-muted">
              <div className={cn('absolute h-3 rounded', r.color)} style={{ left: `${left}%`, width: `${Math.max(0.5, (r.ms / total) * 100)}%` }} />
            </div>
            <span className="text-right font-mono">{formatMs(r.ms)}</span>
          </div>
        );
      })}
      <div className="grid grid-cols-[220px_1fr_80px] gap-3 border-t border-app pt-3 text-[12.5px] font-semibold">
        <span>Total</span>
        <span />
        <span className="text-right font-mono">{formatMs(t.totalMs)}</span>
      </div>
      <p className="text-[12px] text-muted">
        Each send opens a fresh connection, so TTFB includes DNS, TCP and TLS setup (like curl). {response.httpVersion} · {response.method}{' '}
        <span className="selectable font-mono">{response.url}</span>
      </p>
    </div>
  );
}

function TestsView({ response }: { response: ResponseView }) {
  const tests = response.testResults ?? [];
  if (!tests.length)
    return (
      <Empty title="No tests">
        Add tests in the request's Scripts tab, e.g. <code className="font-mono">{"ls.test('ok', () => ls.response.to.have.status(200))"}</code>
      </Empty>
    );
  const passed = tests.filter(t => t.passed).length;
  const skipped = tests.filter(t => t.skipped).length;
  return (
    <div className="flex flex-col">
      <div className="flex gap-3 border-b border-app px-3 py-2 text-[12.5px]">
        <span className="text-emerald-700 dark:text-emerald-400">{passed} passed</span>
        <span className="text-rose-700 dark:text-rose-400">{tests.length - passed - skipped} failed</span>
        {skipped > 0 && <span className="text-muted">{skipped} skipped</span>}
      </div>
      {tests.map((t, i) => (
        <div key={i} className="flex items-start gap-2 border-b border-app px-3 py-2">
          {t.skipped ? (
            <CircleSlash className="mt-0.5 size-4 shrink-0 text-muted" />
          ) : t.passed ? (
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-500" />
          ) : (
            <XCircle className="mt-0.5 size-4 shrink-0 text-rose-500" />
          )}
          <div className="min-w-0 flex-1">
            <div className={cn(t.skipped && 'text-muted')}>{t.name}</div>
            {t.error && !t.passed && <div className="selectable mt-0.5 font-mono text-[12px] text-rose-700 dark:text-rose-400">{t.error}</div>}
          </div>
          <span className="shrink-0 text-[11px] text-muted">{t.category}</span>
          <span className="w-14 shrink-0 text-right text-[11px] text-muted">{formatMs(t.durationMs)}</span>
        </div>
      ))}
    </div>
  );
}

/** Console lines. The find query searches only the lines the level filter shows, and reports their count. */
function ConsoleView({
  response,
  query,
  active,
  nav,
  onTotal,
}: {
  response: ResponseView;
  query: RegExp | null;
  active: number;
  nav: number;
  onTotal: (total: number) => void;
}) {
  const [level, setLevel] = useState('all');
  const lines = useMemo(() => (response.console ?? []).filter(l => level === 'all' || l.level === level), [response.console, level]);
  const found = useMemo(() => (query ? findInRows(query, lines.map(l => l.text)) : null), [query, lines]);
  useEffect(() => onTotal(found?.total ?? 0), [found, onTotal]);
  useEffect(() => () => onTotal(0), [onTotal]);
  if (!(response.console ?? []).length) return <Empty title="Console is empty">Output from console.log() in scripts appears here.</Empty>;
  const tone: Record<string, string> = {
    error: 'text-rose-700 dark:text-rose-400',
    warn: 'text-amber-700 dark:text-amber-400',
    info: 'text-sky-700 dark:text-sky-400',
    debug: 'text-muted',
  };
  return (
    <div className="flex flex-col">
      <div className="flex gap-1.5 border-b border-app px-3 py-1.5">
        {['all', 'log', 'info', 'warn', 'error', 'debug'].map(l => (
          <button
            key={l}
            onClick={() => setLevel(l)}
            className={cn('rounded-full px-2.5 py-0.5 text-[12px] capitalize', level === l ? 'bg-accent text-on-accent' : 'bg-muted text-muted hover:text-app')}
          >
            {l}
          </button>
        ))}
      </div>
      <div className="selectable font-mono text-[12px]">
        {lines.map((l, i) => (
          <div key={i} className="flex gap-3 border-b border-app px-3 py-1">
            <span className="shrink-0 text-muted">{new Date(l.timestampMs).toLocaleTimeString([], { hour12: false })}</span>
            <span className={cn('w-10 shrink-0 uppercase', tone[l.level])}>{l.level}</span>
            <span className={cn('min-w-0 flex-1 whitespace-pre-wrap break-all', tone[l.level])}>
              <Highlighted text={l.text} {...rowFind(found ?? undefined, i, active)} scrollKey={nav} />
            </span>
            <span className="shrink-0 text-[11px] text-muted">{l.source}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
