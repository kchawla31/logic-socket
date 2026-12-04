# Response search: implementation plan

**Goal:** you can search the text of any response, in every response tab, with one find bar and one shortcut (⌘F / Ctrl+F). That includes bodies too large to load in full.

**Status:** proposed (v2) · **Target release:** 0.1.13 · **Scope:** `apps/desktop` (React frontend + Tauri commands)

**Changes from v1** (all from the architect review): adds the acceptance criteria (G1, G6, G13); `response_find` is an `async` command (Q4, G11); `FindHit` carries the page to load and the hit's position in it (R1, G7, R5, R6); a full-body hit always switches to Raw and `seekPage` returns the page (Q1, G8, G12); the console counts its own matches (Q2); the full search starts after the text shown (Q3, R8); `isDescendantPath` (G3); next/previous/hand-off are pure functions (G4, G10); no `webBridge` mirror (G5); the cross-tab count claim is narrowed (R2); `revealToken` and the lint comment (R3); the pane focus fix (R4), with Copy button changes out of scope (Q5); no-match styling stays a red border (Q6).

---

## 1. Problem

The response pane has no usable search today:

| View | Rendered by | Search today | Why |
|---|---|---|---|
| Preview, JSON | `JsonTree` (`src/components/editors.tsx:314`) | None | Plain React DOM. Collapsed nodes (`slides: [2 items]`) render no children, and lists stop at 200 entries (`JsonNode` `limit`). |
| Preview, HTML excerpt / text / truncated excerpt | `<p>` / `<pre>` (`ResponsePane.tsx:281-296`) | None | Plain DOM. |
| Preview / Raw, paged window | `<pre>{bodyPage.text}</pre>` (`ResponsePane.tsx:264`, `:303`) | None | Only one 96 KB window (`BODY_PAGE`) is in memory. |
| Raw, normal body | `CodeEditor` (CodeMirror) | Hidden | `GraphiteSearchPanel` exists, but ⌘F only works after you click into the editor, and nothing shows that search exists. |
| Headers, Cookies, Timeline, Console | Tables / divs | None | Plain DOM. |

The Tauri webview (WKWebView / WebView2) has no built-in ⌘F find, so the app has to provide one.

## 2. User-facing behaviour

1. **Open.** ⌘F / Ctrl+F while focus or the last click is inside the response pane, or click the new **Find** button (magnifier icon) beside Copy in the response tab bar.
2. **Find bar** sits between the tab bar and the content:
   `[ query input ] [Case] [Regex] [Word]  3 of 12  [↑] [↓]  [×]`
   It uses the same styles as the CodeMirror `cm-ls-search` panel.
3. **Typing** highlights every match in the current tab and scrolls to the first match after the current position. Updates are debounced by 120 ms.
4. **Enter / ↓** goes to the next match, **Shift+Enter / ↑** to the previous one. Both wrap around, except in a partial body (see 9).
5. **Esc** or **×** closes the bar, clears highlights and returns focus to the pane.
6. **Switching tabs** keeps the query and recomputes matches for the new tab. The active index resets to 0.
7. **A new response** (`response.id` changes) keeps the bar open and the query, and recomputes matches.
8. **JSON Preview** expands collapsed objects and arrays that contain a match, and reveals rows hidden by the 200-entry limit.
9. **Truncated or paged bodies** show matches in the loaded window. When the window runs out of matches, the bar offers **"Search full response ↓"** (and ↑). This asks the backend for the next match in the full body, **switches to the Raw tab**, loads the window that contains the match and makes it the active match. Enter on the last match of the window (or Shift+Enter on the first) does the same hand-off, from Preview as well as from Raw.
10. **Counts** are capped at 999 (shown as `999+`), the same as `matchCount` in `searchPanel.ts`. For a paged window the label reads `3 of 12 in this part`.
11. **Messages:** an invalid regex shows "That regular expression is not valid." (reuse `searchHint`). Zero matches gives the input a red border and shows neutral `No results` text. A full-body search that finds nothing more shows the toast "No more matches in the full response" with the same red border, and the active match doesn't change.
12. **Tabs not searched** (Timing, Tests) show the bar disabled with "Search isn't available in this tab".

## 3. Architecture

```
ResponsePane
 ├─ useResponseFind()            ← find state: query, flags, open, activeIndex
 ├─ <ResponseFindBar/>           ← UI only
 ├─ tab content gets `find` props:
 │    Preview JSON  → <JsonTree highlight={…}/>          (path-based matches)
 │    Raw editor    → <CodeEditor find={…}/>             (CodeMirror decorations)
 │    <pre>/tables  → <Highlighted text … />             (string matches)
 │    Console       → <ConsoleView query={…} onTotal={…}/> (counts after its level filter)
 └─ paged bodies   → api.responseFind() → seekPage(pageOffset) → Raw   (Rust streaming search)

src/lib/find.ts  ← pure, unit-tested: buildMatcher, findAll, jsonMatches, isDescendantPath,
                   nextIndex, prevIndex, handoff, byteToCharIndex
```

**One matcher for everything.** `buildMatcher()` turns `{text, caseSensitive, regexp, wholeWord}` into a single JS `RegExp`, and every view uses it. The Rust command gets the *pattern source* built by the same function, so the JSON escape rule (`\n` also matches the two characters `\n`) lives in one place.

**Counts across tabs.** The matcher is the same everywhere, but the text isn't. JSON Preview matches keys without their quotes and values as `JSON.stringify` prints them, while Raw matches the pretty-printed text with quotes, `:`, `,` and braces. So queries like `"title"` or `: 1` can give different counts. **For a literal query with no JSON punctuation, Raw and Preview give the same count**; that's the promise, and the only one the tests check.

## 4. Implementation steps

### Step 1: Pure find logic: `src/lib/find.ts` (new)

```ts
export interface FindQuery {
  text: string;
  caseSensitive: boolean;
  regexp: boolean;
  wholeWord: boolean;
}

export interface TextMatch { from: number; to: number }   // UTF-16 indices into the string

export const FIND_LIMIT = 999;

/** Pattern source shared with the Rust `response_find` command. Null when the query is empty. */
export function findPattern(q: FindQuery, jsonEscapes: boolean): string | null;

/** Compiled `g` (+`i`) RegExp, or `{ error }` for an invalid pattern. */
export function buildMatcher(q: FindQuery, jsonEscapes: boolean): RegExp | { error: string } | null;

/** All matches in `text`, skipping zero-length matches, stopping at `limit`. */
export function findAll(re: RegExp, text: string, limit = FIND_LIMIT): TextMatch[];

/** Matches across several strings (header rows, console lines) with one global index. */
export function findInRows(re: RegExp, rows: string[], limit = FIND_LIMIT):
  { perRow: TextMatch[][]; offsets: number[]; total: number };

export interface JsonMatch { path: string; part: 'key' | 'value'; from: number; to: number }

/** Depth-first, document-order walk of a parsed JSON value.
 *  Keys are matched against the key text and primitives against JSON.stringify(v),
 *  exactly what JsonNode renders. `ancestors` holds every container path that
 *  must be open for a match to be visible. */
export function jsonMatches(value: unknown, re: RegExp, limit = FIND_LIMIT):
  { matches: JsonMatch[]; ancestors: Set<string> };

/** JSON path rules, moved out of JsonNode so both use the same strings. */
export function childPath(parent: string, key: string, isArray: boolean): string;

/** True when `path` is strictly inside `ancestor`: it starts with it AND the next character
 *  is `.` or `[`. So `$.ab` is not inside `$.a`. */
export function isDescendantPath(path: string, ancestor: string): boolean;

/** Next / previous active index. Wrap around in a full body; in a partial window, stepping
 *  past either end returns 'handoff' so the caller starts a full-body search instead. */
export function nextIndex(active: number, total: number, partial: boolean): number | 'handoff';
export function prevIndex(active: number, total: number, partial: boolean): number | 'handoff';

/** The active index after `total` changes: clamped to `total - 1`, 0 when empty. */
export function clampIndex(active: number, total: number): number;

/** The Raw-tab match to make active after a full-body hand-off: the first match whose
 *  `from >= charIndex`, else the last match, else -1. */
export function handoff(matches: TextMatch[], charIndex: number): number;

/** Converts a UTF-8 byte offset inside `text` to a UTF-16 index. Only for tests and the
 *  fallback in Step 7; the backend returns `charIndex` itself. */
export function byteToCharIndex(text: string, byteOffset: number): number;
```

Details:
- `findPattern`: when `regexp` is off, escape the text with `/[.*+?^${}()|[\]\\]/g`. When it's on, run `jsonEscapePattern` (from `searchPanel.ts`) if `jsonEscapes` is set. With `wholeWord`, wrap the pattern as `\b(?:…)\b`.
- `buildMatcher` uses flags `g` plus `i` when `!caseSensitive`. It catches `SyntaxError` and returns `{ error: 'That regular expression is not valid.' }`.
- `findAll`: loop `re.exec`. When `m[0] === ''`, set `re.lastIndex++` and `continue` (empty matches are never highlighted). Reset `re.lastIndex = 0` before each call.
- `jsonMatches`: reuse `childPath` (move the expression from `editors.tsx:296` here and import it in `JsonNode`). For each match, add every prefix path from `$` down to the match's parent to `ancestors`.
- Leave `searchPanel.ts`'s `matchCount` as is (it counts inside CodeMirror state).

### Step 2: Find state hook and bar: `src/views/ResponseFind.tsx` (new)

```ts
export function useResponseFind(): {
  open: boolean; setOpen(v: boolean): void;
  query: FindQuery; setQuery(q: FindQuery): void;
  debounced: FindQuery;               // 120 ms behind `query`
  active: number; setActive(i: number): void;
  inputRef: RefObject<HTMLInputElement>;
  openAndFocus(): void;               // open, focus, select the input text
};

export function ResponseFindBar(props: {
  find: ReturnType<typeof useResponseFind>;
  total: number;                      // match count for the current tab
  capped: boolean;                    // total hit FIND_LIMIT
  partial: boolean;                   // paged window: shows "in this part" + full-search buttons
  error: string | null;               // from buildMatcher / searchHint
  noMatch: boolean;                   // red border + "No results" (also after a null full search)
  disabled?: string;                  // reason text for Timing/Tests
  searchingFull: boolean;
  onNext(): void; onPrev(): void;
  onFullNext?(): void; onFullPrev?(): void;   // absent when response_find isn't available
  onClose(): void;
});
```

- Keyboard handling is on the input: `Enter` → next, `Shift+Enter` → prev, `Escape` → close. The handler calls `stopPropagation()` so App's global handler never sees these keys.
- Toggles use `aria-pressed`, like `searchPanel.ts`'s `toggle()`. The count element has `aria-live="polite"`.
- No match: the input gets a red border (`border-rose-500`, as `ResponsePane.tsx:527` uses `text-rose-500`) and the count shows `No results` in the normal muted text colour. No red text.
- Use the `Button` / `IconButton` from `components/ui.tsx`. Don't add new CSS; reuse the token classes (`border-app`, `bg-muted`, `text-muted`).
- The full-search buttons render only when `onFullNext` / `onFullPrev` are given.

### Step 3: Wire into `ResponsePane.tsx`

1. Create `const find = useResponseFind();`.
2. **Shortcut and focus:** give the root `div` `tabIndex={-1}` and `outline-none`, and on mouse-down focus it with `paneRef.current?.focus({ preventScroll: true })` **unless the target is inside a `button`, `input`, `textarea`, `select` or `[contenteditable]`** (`(e.target as Element).closest('button,input,textarea,select,[contenteditable]')`). So the console level buttons and the Copy button keep their focus and no focus ring appears.
   ```ts
   onKeyDown={e => {
     if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); find.openAndFocus(); }
   }}
   ```
   CodeMirror editors elsewhere (request body) keep their own ⌘F because the event never reaches this div.
3. **Tab bar `right` slot:** add `<IconButton label={`Find (${modKey()} F)`}><Search/></IconButton>` before the `CopyButton`. Show it on every tab except Timing and Tests. **The Copy buttons don't change in this plan.**
4. **Matches per tab.** One `useMemo` keyed on `[tab, find.debounced, response.id, bodyPage, json]` that returns `{ total, capped, error, payload }`:

   | Tab / state | Source text | Matcher call |
   |---|---|---|
   | preview + `bodyPage` | `bodyPage.text` | `findAll` |
   | preview + image | none | disabled ("Search isn't available for images") |
   | preview + `json` | `json` | `jsonMatches` (jsonEscapes = true) |
   | preview + HTML `page` | `page` | `findAll` |
   | preview + truncated excerpt | `responseExcerpt(bodyText)` | `findAll` |
   | preview + auth excerpt | `presentError(bodyText, 400)` | `findAll` |
   | preview + plain | `bodyText` | `findAll` |
   | raw + paged/truncated `<pre>` | `bodyPage?.text ?? bodyText` | `findAll` |
   | raw + `CodeEditor` | the same string passed as `value` (pretty JSON or text) | `findAll` (jsonEscapes when JSON) |
   | headers | rows `name + ': ' + value` | `findInRows` (highlight name and value separately using the `name.length + 2` offset) |
   | cookies | `c.value` rows | `findInRows` |
   | timeline | prefix + `t.text` rows | `findInRows` |
   | console | see below | `ConsoleView` counts |

   **Console:** `ConsoleView` keeps its own `level` filter state. It takes a `query: RegExp | null` prop and an `active: number` prop, runs `findInRows` over the lines left after its level filter, highlights them, and reports the total up through `onTotal(total, capped)`. `ResponsePane` uses that total for the bar. Lines hidden by the filter are never counted.

   Factor the editor value expression (`(json !== undefined && prettyJson(...)) || response.bodyText`) into a `useMemo` (`rawText`) so the editor and the matcher share one string and the JSON isn't pretty-printed twice.
5. **Active index:** `find.setActive(clampIndex(find.active, total))` when `total` changes. Next and previous use `nextIndex` / `prevIndex`; a `'handoff'` result calls `onFullNext` / `onFullPrev` (Step 7).
6. **Scroll the active match into view (DOM views):** after commit, run
   ```ts
   useEffect(() => {
     contentRef.current?.querySelector('[data-find-active]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
   }, [find.active, matchesKey]);
   ```
   `contentRef` is the `min-h-0 flex-1 overflow-auto` div at `ResponsePane.tsx:262`.
7. **Reset:** the existing `useEffect` on `response?.id` (`:48`) also calls `find.setActive(0)`.

### Step 4: Highlighting plain text: `Highlighted` in `src/components/ui.tsx`

```tsx
export function Highlighted({ text, matches, active }: {
  text: string; matches: TextMatch[]; active: number /* index into matches, -1 for none */;
}) {
  // split text at match boundaries →
  // <mark className="find-mark" data-find-active={i === active || undefined}>…</mark>
}
```

- Add to `index.css`:
  ```css
  mark.find-mark { background: color-mix(in oklab, var(--accent) 22%, transparent); color: inherit; border-radius: 2px; }
  mark.find-mark[data-find-active] { background: color-mix(in oklab, var(--accent) 55%, transparent); outline: 1px solid var(--accent); }
  ```
  Check contrast in light and dark themes against `--accent`.
- Replace the bare `{text}` in the `<pre>`, `<p>`, header, cookie, timeline and console renderers with `<Highlighted …/>` when the bar is open. When it's closed, keep the raw string so nothing changes.
- **Performance:** a 96 KB window with 999 marks is about 2,000 nodes, which is fine. Above the cap, matches beyond 999 aren't highlighted and the count reads `999+`.

### Step 5: JSON tree search (`src/components/editors.tsx`)

1. Add a context so the search state doesn't have to be passed through every `JsonNode`:
   ```ts
   interface JsonFind {
     byPath: Map<string, { key: TextMatch[]; value: TextMatch[]; activeKey?: number; activeValue?: number }>;
     ancestors: Set<string>;
     activePath: string | null;
     revealToken: number;            // bumps when the query, the active match or response.id changes
   }
   const JsonFindContext = createContext<JsonFind | null>(null);
   ```
   `JsonTree` takes a new optional `find?: JsonFind` prop and wraps its children in the provider. `ResponsePane` bumps `revealToken` on a new `response.id` too, so a new response re-applies expansion for the current query.
2. **Auto-expand** in `JsonNode`:
   ```ts
   const find = useContext(JsonFindContext);
   // Runs only when revealToken changes, on purpose: depending on `find` or `path` would
   // re-open nodes the user collapsed. Children mounted after a parent expands run this
   // on mount, which keeps the expansion going down the tree.
   // eslint-disable-next-line react-hooks/exhaustive-deps
   useEffect(() => { if (find?.ancestors.has(path)) setOpen(true); }, [find?.revealToken]);
   ```
   This uses an effect rather than a derived `open || ancestors.has(path)`, so you can still collapse a node while the search is active. Nodes stay expanded after the search is closed, which is expected.
3. **Reveal past the 200-entry limit:** when `isDescendantPath(find.activePath, path)`, work out the child index from the next path segment. If it's `>= limit`, call `setLimit(index + 50)`. Run this in the same effect.
4. **Render marks:** the key `<button>` renders `<Highlighted text={k} matches={entry.key} active={…}/>`. The primitive `<span>` renders `<Highlighted text={JSON.stringify(v)} …/>`. Clicking a key still copies its path, since `<mark>` is inside the button.
5. `ResponsePane` builds `byPath` from `jsonMatches().matches`, so the global active index maps to `(path, part, n)`.
6. **Big trees:** `jsonMatches` is O(n) over a value parsed from at most `DISPLAY_BODY_LIMIT` (128 KB), so it's cheap. Debouncing covers typing.

### Step 6: Raw tab CodeMirror wiring

`@codemirror/search` only highlights matches while its own panel is open. So the response editor gets its own small decoration extension instead of opening a second panel.

1. Add to `src/lib/searchPanel.ts`:
   ```ts
   export const setFindMarks = StateEffect.define<{ ranges: TextMatch[]; active: number }>();
   export const findMarks = StateField.define<DecorationSet>({
     create: () => Decoration.none,
     update(deco, tr) {
       for (const e of tr.effects) if (e.is(setFindMarks)) return buildDeco(e.value);
       return deco.map(tr.changes);
     },
     provide: f => EditorView.decorations.from(f),
   });
   // buildDeco: Decoration.mark({ class: 'cm-ls-find' }) per range,
   //            'cm-ls-find cm-ls-find-active' for the active one (ranges are sorted).
   ```
   Add `.cm-ls-find` and `.cm-ls-find-active` styles to `editorTheme.ts`, next to the `.cm-ls-search*` rules, with the same colours as `mark.find-mark`.
2. `CodeEditor` gets optional props:
   ```ts
   find?: { ranges: TextMatch[]; active: number };
   onFindShortcut?: () => void;
   ```
   - Keep an `EditorView` ref via `onCreateEditor`.
   - When `find` changes, dispatch `setFindMarks.of(find)`. If there's an active range, also dispatch `EditorView.scrollIntoView(range.from, { y: 'center' })`. Don't move the selection, so copying a selection still works.
   - When `onFindShortcut` is set, add `Prec.highest(keymap.of([{ key: 'Mod-f', run: () => { onFindShortcut(); return true; } }]))`. ⌘F inside the read-only response editor then opens the pane's bar instead of CodeMirror's panel, so there's only ever one find UI.
3. The ranges are UTF-16 indices into the same `rawText` string the editor holds, so CodeMirror positions match exactly.

### Step 7: Searching the full body of truncated or paged responses

**Backend: `apps/desktop/src-tauri/src/lib.rs`**
- `regex` is already a workspace dependency (`crates/convert`, `crates/mcp`); add `regex = { workspace = true }` (or `"1"`) to `apps/desktop/src-tauri/Cargo.toml`. It adds no new download.
- Types and command:
  ```rust
  #[derive(Serialize)]
  #[serde(rename_all = "camelCase")]
  struct FindHit {
      offset: u64,       // byte offset of the match in the full body
      end: u64,          // byte offset just past the match
      page_offset: u64,  // the page to load: response_slice(page_offset) returns exactly it
      char_index: u32,   // UTF-16 index of the match start in that page's text
      char_end: u32,     // UTF-16 index of the match end, clamped to the page's text length
  }

  #[tauri::command]
  async fn response_find(state: State<'_, AppState>, id: String, pattern: String,
                         case_sensitive: bool, from: u64, backwards: bool)
      -> CmdResult<Option<FindHit>>
  ```
- **Async, never blocking the UI** (a sync Tauri v2 command runs on the main thread, so a multi-GB scan would freeze the window). In the async body, before any `.await`:
  1. resolve `response_doc` and call `missing_body(&doc)?`;
  2. take owned data out of `State`: either the `body_path: PathBuf`, or the `Vec<u8>` from `state.engine.response_body(&doc)`. Like `response_slice` (`lib.rs:624-645`), return the "full response body is missing" error when `doc.bytes > 0` and the bytes are empty.
  3. Then `tauri::async_runtime::spawn_blocking(move || scan(...)).await`. `AppState` isn't `Clone` and isn't behind an `Arc`, so `State` must not be held across the await; `Engine` is `Clone` (`crates/engine/src/lib.rs:97`) if a handle is needed.
- **Pattern:** compile with `regex::bytes::RegexBuilder::new(&pattern).case_insensitive(!case_sensitive).multi_line(true).size_limit(1 << 20)`. On error, return `"That search pattern isn't supported for the full response."`. The JS and Rust syntaxes differ for lookarounds and backreferences; the frontend shows this message and in-window search still works.
- **Forward scan:** read 1 MiB chunks starting at `from`, carrying an overlap of `FIND_OVERLAP = 64 KiB` between chunks. Take the first match whose start is `>= from` and isn't inside the overlap already scanned. Return absolute offsets.
- **Backward scan:** walk chunks from `from` down to 0 and return the *last* match that ends `<= from`.
- Known limit: a single match longer than 64 KiB that straddles a chunk boundary can be missed. Document this in a code comment.
- **The page and the hit's position in it** (so the frontend never converts bytes to characters itself):
  1. `page_offset = char_start(hit.offset.saturating_sub(256))`: 256 bytes of context above the match, snapped to a UTF-8 boundary exactly as `response_slice` snaps its offset.
  2. Build that page by calling **the same** `page_from_bytes` / `read_page_file` that `response_slice` uses (`lib.rs:665` / `:705`, with `BODY_PAGE` at `:445` and `char_start` at `:648`); don't re-implement the decoding. `lossy_prefix` stops a page at the first invalid byte (the next page starts with one U+FFFD for it), so the page may end before the hit.
  3. If the hit lies inside `[page.offset, page.next_offset)`, `char_index` / `char_end` are the UTF-16 lengths of the page text up to the hit's start / end, with `char_end` clamped to the page's text length when the match runs past the page end.
  4. Otherwise fall back to `page_offset = char_start(hit.offset)`, build that page the same way, and compute `char_index` (0) and `char_end` from it.
- Register `response_find` in `generate_handler!` next to `response_slice` (around `lib.rs:1388`).
- `webBridge.ts` doesn't mirror `response_slice`, so it doesn't get `response_find` either.

**Frontend**
- `api.ts`:
  ```ts
  export interface FindHit { offset: number; end: number; pageOffset: number; charIndex: number; charEnd: number }
  responseFind: (id: string, pattern: string, caseSensitive: boolean, from: number, backwards: boolean) =>
    invoke<FindHit | null>('response_find', { id, pattern, caseSensitive, from, backwards }),
  ```
  Feature-check the command once (the web build doesn't have it). When it's unavailable, don't pass `onFullNext` / `onFullPrev`, so the full-search buttons are hidden and `'handoff'` results just wrap.
- **`seekPage` / `loadPage` return the page.** Today `loadPage` calls `setTab('raw')` and returns `void`, and `seekPage` swallows errors with a toast and does nothing when `bodyAction` is set (`ResponsePane.tsx:118-133`). Change both to return `Promise<BodyPage | null>`: the page on success, `null` when busy (`bodyAction` set) or on error (after the existing toast). They keep switching to Raw.
- In `ResponsePane`, when `note || bodyPage` (the body isn't fully loaded), pass `partial` and the full-search handlers to the bar.
  - **Start offset.** `onFullNext`: `from = bodyPage ? bodyPage.nextOffset : utf8Length(shownText)`, where `shownText` is the text actually shown in the current view (e.g. `responseExcerpt(bodyText)` in Preview). `onFullPrev`: `from = bodyPage?.offset ?? 0`, `backwards = true`. With no `bodyPage`, `bodyText` comes from a lossy decode, where each invalid byte becomes U+FFFD (3 bytes in UTF-8), so the start can drift forward past a few bytes and skip a match there. Accept this and document it in a code comment; it doesn't apply once a page is loaded. The Preview auth excerpt (`presentError`) isn't a prefix of `bodyText`, but it only shows when the body isn't partial, so it never starts a full search.
  - Call `responseFind`. On `null`: toast "No more matches in the full response", set `noMatch` (red border), leave `active` unchanged.
  - On a hit: `const page = await seekPage(hit.pageOffset)` (this switches to Raw). On `null`, leave `active` unchanged. Otherwise compute the Raw-tab matches of `page.text` and set `active = handoff(rawMatches, hit.charIndex)`. If the match runs past the page (`charEnd` was clamped), it's still marked active.
  - Use the existing `bodyAction` guard (`'open'`) so seeks don't overlap. Show `searchingFull` in the bar as a spinner on the button.
- **Automatic hand-off:** `nextIndex` / `prevIndex` return `'handoff'` past either end of a partial window, which calls `onFullNext` / `onFullPrev`. This applies in Preview too, and the hand-off switches to Raw.

### Step 8: Command palette (optional, small)

Add a "Find in response" entry to `CommandPalette.tsx` that dispatches a `ls:find-response` window event. `ResponsePane` listens for it and calls `find.openAndFocus()`.

## 5. Features & acceptance criteria

### F1 · Find bar and search in every tab (PR 1)
- AC1.1 With focus or the last click inside the response pane, ⌘F / Ctrl+F opens the find bar and focuses its input; the Find button in the response tab bar does the same.
- AC1.2 ⌘F inside the request body editor still opens CodeMirror's own search panel, not the response find bar; ⌘F inside the read-only Raw response editor opens the response find bar.
- AC1.3 Typing a query highlights every match in the current tab (Preview text, Raw, Headers, Cookies, Timeline, Console) and the bar shows "n of total"; above 999 matches it shows "999+".
- AC1.4 Enter or ↓ makes the next match active and Shift+Enter or ↑ the previous one, wrapping around at either end of a fully loaded body; the active match is scrolled into view.
- AC1.5 Esc or × closes the bar, removes every highlight and returns focus to the response pane.
- AC1.6 Switching tabs keeps the query and recomputes the matches with the first match active; a new response keeps the bar open with the same query.
- AC1.7 For a literal query with no JSON punctuation, Raw and Preview show the same match count for the same JSON response.
- AC1.8 The Case, Regex and Word toggles change what matches; an invalid regex shows "That regular expression is not valid." and nothing crashes.
- AC1.9 A query with no matches gives the input a red border and shows neutral "No results" text.
- AC1.10 In the Console tab, only lines shown by the selected level filter are searched and counted.
- AC1.11 On the Timing and Tests tabs the bar is disabled and says "Search isn't available in this tab".
- AC1.12 Clicking a button, input or editable element inside the response pane keeps focus on that element, and the pane itself shows no focus ring.
- AC1.13 `find.test.ts` unit tests cover findPattern, buildMatcher, findAll (overlaps, zero-length patterns, the 999 limit), findInRows, jsonMatches, childPath, byteToCharIndex, nextIndex/prevIndex/clampIndex/handoff, and isDescendantPath (`$.ab` is not inside `$.a`); `searchPanel.test.ts` covers the findMarks field.

### F2 · Search in the JSON Preview tree (PR 2)
- AC2.1 Searching a key or value in JSON Preview expands every collapsed object and array that contains a match, and the matches step in document order.
- AC2.2 When the active match is in an array item past the first 200 entries, that item is revealed and scrolled into view.
- AC2.3 Matching keys and values are highlighted in the tree, and clicking a highlighted key still copies its path.
- AC2.4 A node can be collapsed by hand while the search is open, and a new response re-expands the nodes that contain matches for the current query.

### F3 · Full-body search for truncated and paged responses (PR 3)
- AC3.1 For a truncated or paged body, the count reads "n of total in this part" and the bar offers Search full response ↓ and ↑.
- AC3.2 Enter on the last match of the loaded part, or Search full response ↓, finds the next match in the full body, switches to Raw, loads the page that contains it and makes it the active match; Shift+Enter on the first match, or ↑, does the same backwards. This works from Preview and from Raw.
- AC3.3 When the full body has no further match, a toast says "No more matches in the full response", the input gets the red border and the active match doesn't change.
- AC3.4 Searching the full body of a response of several GB doesn't freeze the window while the scan runs.
- AC3.5 Rust tests: forward and backward find in memory and in a temp file larger than twice the chunk size; a match straddling a chunk boundary is found; multibyte UTF-8 (`héllo`) gives offsets on character boundaries; `from` at or past the end gives None; an invalid pattern gives an error; the case-insensitive flag works.
- AC3.6 Rust tests: `charIndex` and `charEnd` agree with the text of `response_slice(pageOffset)`, including a body with an invalid byte between `pageOffset` and the hit, and a hit in the last 96 KB of a body larger than `BODY_PAGE`.
- AC3.7 A pattern the full-body search can't compile shows "That search pattern isn't supported for the full response." and in-window search keeps working.
- AC3.8 Where the full-body search isn't available (web build), the Search full response buttons are hidden and stepping past the end of the part wraps instead.

### F4 · Command palette and docs (PR 4, optional)
- AC4.1 The command palette has a "Find in response" entry that opens the response find bar and focuses it.
- AC4.2 `docs/FEATURES.md` describes response search, including "in this part" counts and the full-body search.

## 6. Tests

**Vitest: `src/lib/find.test.ts` (new).** Pure functions only: no jsdom and no component tests in this plan (vitest has no jsdom environment, and the existing tests are plain `.test.ts`).
- `findPattern`: escapes literal specials (`a.b`, `$x`, `(1)`), applies `jsonEscapePattern` only in regex+JSON mode, and wraps `\b` for whole word.
- `buildMatcher`: case flag, invalid regex → `{ error }`, empty text → `null`.
- `findAll`: overlapping candidates (`aa` in `aaaa` → 2), zero-length patterns (`^`, `a*`) don't loop forever, the limit stops at 999.
- `findInRows`: the global index stays continuous across rows and `offsets` is correct.
- `jsonMatches`: on `{"slideshow":{"author":"Yours Truly","slides":[{"title":"Wake up"}]}}`:
  - `"Truly"` → value match at `$.slideshow.author`.
  - `"title"` → key match at `$.slideshow.slides[0].title`, and `ancestors` ⊇ `{$, $.slideshow, $.slideshow.slides, $.slideshow.slides[0]}`.
  - numbers, booleans and `null` match on their printed form (`true`, `42`).
  - string values match including quotes, since `JSON.stringify` is what's rendered.
  - keys needing brackets (`"a-b"`) produce `$["a-b"]`.
- `isDescendantPath`: `$.a.b` and `$.a[0]` are inside `$.a`; `$.ab` and `$.a` itself are not.
- `nextIndex` / `prevIndex`: wrap in a full body; return `'handoff'` past either end of a partial window; total 0.
- `clampIndex` and `handoff` (first match at or after `charIndex`, last match, empty list).
- `byteToCharIndex`: ASCII, 2-, 3- and 4-byte characters, surrogate pairs.
- `childPath`: matches the old `JsonNode` behaviour (add snapshot cases).

**Vitest: `src/lib/searchPanel.test.ts`**
- `findMarks` field: applying `setFindMarks` creates decorations, an empty range list clears them, and the active class is on the right range.

**Rust: `lib.rs` `#[cfg(test)]` module**
- Forward and backward find in an in-memory body and in a temp file larger than 2 × chunk size.
- A match straddling a chunk boundary is found.
- Multibyte UTF-8 (`"héllo"`) returns byte offsets on character boundaries.
- `from` at or past the end → `None`. An invalid pattern → `Err`.
- Case-insensitive flag.
- `charIndex` / `charEnd` agree with `response_slice(pageOffset).text`: a plain body, a body with an invalid byte between `pageOffset` and the hit (exercises the fallback), and a hit in the last `BODY_PAGE` of a larger body.

**Manual QA (with `/run` or `npm run tauri dev`)**
1. httpbin `/json`: ⌘F, type `Sample` → 1 match, highlighted in Preview. Switch to Raw → same count, highlighted in CodeMirror.
2. Search `title` → the `slides` array expands automatically and the matches step in order.
3. A response with >200 array items, searching an item past index 200 → revealed and scrolled to.
4. Headers tab: search `content-type`.
5. A >128 KB response (e.g. `https://httpbin.org/bytes/500000` or a large fixture in `fixtures/`): the count shows "in this part", and Enter past the last match (from Preview) switches to Raw and loads the next window with the match active. Shift+Enter goes back.
6. Invalid regex `(` → error message, no crash.
7. ⌘F inside the *request* body editor still opens CodeMirror's own panel, not the response bar.
8. Console tab with a level filter on: hidden lines aren't counted.
9. Click a console level button and the Copy button: they keep focus, no focus ring on the pane.
10. Light and dark theme contrast on marks; a query with no match shows the red border and neutral "No results".
11. Close with Esc → highlights gone, keyboard focus back on the pane.

## 7. Files touched

| File | Change |
|---|---|
| `apps/desktop/src/lib/find.ts` | **new**: pure matcher, JSON walk, path and index helpers, offsets |
| `apps/desktop/src/lib/find.test.ts` | **new**: unit tests |
| `apps/desktop/src/views/ResponseFind.tsx` | **new**: `useResponseFind`, `ResponseFindBar` |
| `apps/desktop/src/views/ResponsePane.tsx` | shortcut and focus fix, bar, per-tab matches, `ConsoleView` query/onTotal, scroll, `seekPage`/`loadPage` returning `BodyPage \| null`, full-body hand-off |
| `apps/desktop/src/components/editors.tsx` | `CodeEditor` `find`/`onFindShortcut`. `JsonTree` find context, auto-expand, limit reveal, marks |
| `apps/desktop/src/components/ui.tsx` | `Highlighted` |
| `apps/desktop/src/lib/searchPanel.ts` | `setFindMarks` / `findMarks` extension |
| `apps/desktop/src/lib/searchPanel.test.ts` | `findMarks` tests |
| `apps/desktop/src/lib/editorTheme.ts` | `.cm-ls-find*` styles |
| `apps/desktop/src/index.css` | `mark.find-mark` styles |
| `apps/desktop/src/lib/api.ts` | `FindHit`, `responseFind`, availability check |
| `apps/desktop/src-tauri/src/lib.rs` | async `response_find`, chunked scan, page via `page_from_bytes`/`read_page_file`, tests, handler registration |
| `apps/desktop/src-tauri/Cargo.toml` | `regex` |
| `apps/desktop/src/components/CommandPalette.tsx` | optional "Find in response" |
| `docs/FEATURES.md` | document response search |

## 8. Delivery order (each step can ship on its own)

1. **PR 1: Core (F1).** Steps 1–4 and 6: `find.ts` and its tests; the find bar, ⌘F, the focus fix and the pane wiring (plain-text views, headers, cookies, timeline, console); CodeMirror marks in Raw. *Every normal response becomes searchable.*
2. **PR 2: JSON Preview (F2).** Step 5: auto-expand, the limit reveal and marks in the tree.
3. **PR 3: Large bodies (F3).** Step 7: the async Rust `response_find` and its tests, then the paged hand-off in the frontend.
4. **PR 4 (optional, F4).** Step 8 and the docs update.

Rough size: PR 1 ≈ 500 lines, PR 2 ≈ 150, PR 3 ≈ 350 (Rust + TS), including tests.

## 9. Risks and decisions

- **JS and Rust regex differences** (lookbehind, backreferences): in-window search uses JS and full-body search uses Rust. Patterns Rust can't compile show a clear message, and in-window search keeps working. *Decision: accept.*
- **Counts differ between JSON Preview and Raw** for queries with JSON punctuation (quotes, `:`, braces). *Decision: accept; only literal queries without JSON punctuation are promised to match.*
- **Start-offset drift without a loaded page:** with only `bodyText` (lossy decode), invalid bytes make the first full search start a few bytes late. *Decision: accept and document; once a page is loaded, `nextOffset` is exact.*
- **Highlights cause re-renders on large DOM views:** mitigated by the 120 ms debounce, the 999 cap and memoised match computation. Marks render only while the bar is open.
- **Auto-expanded JSON nodes stay open after search closes:** this is intentional and matches browser devtools.
- **A pane-level ⌘F needs focus in the pane:** handled with `tabIndex={-1}` and focusing on mouse-down outside controls. If that proves fragile, fall back to a global handler in `App.tsx` that uses "last interacted pane" state.
- **Paged-window counts are per window, not the whole body:** the label says "in this part". A full-body count command can be added later if users ask.

## Constraints
- Scope is `apps/desktop` only; target release 0.1.13.
- No jsdom environment and no component tests in this plan; UI logic is tested through pure functions in `find.ts`.
- No new CSS beyond `mark.find-mark` and `.cm-ls-find*`; reuse the existing token classes.
- `response_find` must not hold Tauri `State` across an await and must scan inside `spawn_blocking`.
- Full-body pages are built with the existing `page_from_bytes` / `read_page_file`, never a second decoder.

## Out of scope
- Removing or changing any Copy button in the response tab bar ("Copy body", "Copy shown text", "Copy full response"); file it separately.
- A total match count across the whole body of a paged response.
- Searching the Timing and Tests tabs, and searching images.
- `response_find` in the web build (`webBridge.ts`).
