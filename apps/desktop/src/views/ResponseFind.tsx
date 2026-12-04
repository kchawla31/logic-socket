import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, X } from 'lucide-react';
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';

import { Button, IconButton, Input } from '../components/ui';
import { type FindQuery } from '../lib/find';
import { cn } from '../lib/utils';

const emptyQuery: FindQuery = { text: '', caseSensitive: false, regexp: false, wholeWord: false };

/** Find state for the response pane. `nav` changes each time the active match should scroll into view. */
export function useResponseFind() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<FindQuery>(emptyQuery);
  const [debounced, setDebounced] = useState<FindQuery>(emptyQuery);
  const [active, setActive] = useState(0);
  const [nav, setNav] = useState(0);
  const [focusTick, setFocusTick] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 120);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    setActive(0);
    setNav(n => n + 1);
  }, [debounced]);

  useEffect(() => {
    if (!focusTick) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusTick]);

  const openAndFocus = useCallback(() => {
    setOpen(true);
    setFocusTick(t => t + 1);
  }, []);

  /** Make match `i` active and scroll to it. */
  const go = useCallback((i: number) => {
    setActive(i);
    setNav(n => n + 1);
  }, []);

  return { open, setOpen, query, setQuery, debounced, active, setActive, go, nav, inputRef, openAndFocus };
}

export type ResponseFind = ReturnType<typeof useResponseFind>;

function FlagButton({ label, title, on, onClick }: { label: string; title: string; on: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      title={title}
      aria-pressed={on}
      onClick={onClick}
      className={cn(
        'h-6 shrink-0 rounded-md px-1.5 text-[11.5px] font-medium',
        on ? 'bg-accent-soft text-accent' : 'text-muted hover:bg-muted hover:text-app',
      )}
    >
      {label}
    </button>
  );
}

export function ResponseFindBar({
  find,
  total,
  capped,
  partial,
  error,
  noMatch,
  disabled,
  searchingFull,
  onNext,
  onPrev,
  onFullNext,
  onFullPrev,
  onClose,
}: {
  find: ResponseFind;
  total: number;
  capped: boolean;
  partial: boolean;
  error: string | null;
  noMatch: boolean;
  disabled?: string;
  searchingFull: boolean;
  onNext: () => void;
  onPrev: () => void;
  onFullNext?: () => void;
  onFullPrev?: () => void;
  onClose: () => void;
}) {
  const q = find.query;
  const set = (patch: Partial<FindQuery>) => find.setQuery({ ...q, ...patch });
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      (e.shiftKey ? onPrev : onNext)();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };
  const status = disabled
    ? disabled
    : error
      ? error
      : !find.debounced.text
        ? ''
        : total === 0
          ? 'No results'
          : `${Math.min(find.active, total - 1) + 1} of ${capped ? `${total}+` : total}${partial ? ' in this part' : ''}`;
  const stepDisabled = !!disabled || !!error || !q.text || (total === 0 && !partial);

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-app px-3 py-1.5">
      <Input
        ref={find.inputRef}
        aria-label="Find in response"
        placeholder="Find in response"
        spellCheck={false}
        disabled={!!disabled}
        value={q.text}
        onChange={e => set({ text: e.target.value })}
        onKeyDown={onKeyDown}
        className={cn('h-7 w-56 min-w-0 flex-1 font-mono text-[12.5px] sm:flex-none', (noMatch || !!error) && !disabled && 'border-rose-500 focus:border-rose-500')}
      />
      <FlagButton label="Aa" title="Match case" on={q.caseSensitive} onClick={() => set({ caseSensitive: !q.caseSensitive })} />
      <FlagButton label=".*" title="Regular expression" on={q.regexp} onClick={() => set({ regexp: !q.regexp })} />
      <FlagButton label="W" title="Whole word" on={q.wholeWord} onClick={() => set({ wholeWord: !q.wholeWord })} />
      <span aria-live="polite" className={cn('min-w-0 truncate px-1 text-[12px]', error && !disabled ? 'text-rose-600 dark:text-rose-400' : 'text-muted')}>
        {status}
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        <IconButton label="Previous match (Shift+Enter)" disabled={stepDisabled || searchingFull} onClick={onPrev}>
          <ChevronUp className="size-4" />
        </IconButton>
        <IconButton label="Next match (Enter)" disabled={stepDisabled || searchingFull} onClick={onNext}>
          <ChevronDown className="size-4" />
        </IconButton>
        {partial && onFullPrev && onFullNext && (
          <>
            <Button size="sm" variant="ghost" disabled={stepDisabled || searchingFull} onClick={onFullPrev} title="Find the previous match in the full response" aria-label="Search full response backwards">
              <ArrowUp className="size-3.5" />
            </Button>
            <Button size="sm" variant="ghost" loading={searchingFull} disabled={stepDisabled} onClick={onFullNext} title="Find the next match in the full response">
              {!searchingFull && <ArrowDown className="size-3.5" />} Search full response
            </Button>
          </>
        )}
        <IconButton label="Close find (Esc)" onClick={onClose}>
          <X className="size-4" />
        </IconButton>
      </div>
    </div>
  );
}
