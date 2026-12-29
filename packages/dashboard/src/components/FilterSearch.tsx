import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { Button, Label, SearchField } from '@heroui/react';

/** Keep the draft, the applied query and external clear actions in sync during IME input. */
export function useFilterSearch(query: string, onChange: (query: string) => void) {
  // Router navigation is asynchronous; acknowledge edits before it updates the URL.
  const [searchQuery, setSearchQuery] = useState(query);
  const composingSearch = useRef(false), clearingSearch = useRef(false), submittedSearch = useRef(query);
  const clearPointer = useRef<AbortController | null>(null);
  const searchTimer = useRef<number | null>(null);
  useEffect(() => () => {
    clearPointer.current?.abort();
    if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
  }, []);
  useEffect(() => {
    submittedSearch.current = query;
    if (!composingSearch.current && !clearingSearch.current) setSearchQuery(query);
  }, [query]);
  const cancelSearchTimer = () => {
    if (searchTimer.current !== null) {
      window.clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
  };
  const changeSearch = (q: string, immediate = false) => {
    setSearchQuery(q);
    if (composingSearch.current || clearingSearch.current) return;
    cancelSearchTimer();
    if (q === submittedSearch.current) return;
    if (immediate) {
      submittedSearch.current = q;
      onChange(q);
      return;
    }
    searchTimer.current = window.setTimeout(() => {
      searchTimer.current = null;
      if (!composingSearch.current && !clearingSearch.current && q !== submittedSearch.current) {
        submittedSearch.current = q;
        onChange(q);
      }
    }, 160);
  };
  const resetSearch = () => {
    cancelSearchTimer();
    clearPointer.current?.abort();
    clearPointer.current = null;
    clearingSearch.current = false;
    composingSearch.current = false;
    submittedSearch.current = '';
    setSearchQuery('');
  };
  const clearSearch = () => {
    const changed = submittedSearch.current !== '';
    resetSearch();
    if (changed) onChange('');
  };
  const searchInput = useRef<HTMLInputElement>(null);
  const searchClearPress: Pick<ComponentProps<typeof Button>, 'onPointerDownCapture'> = {
    onPointerDownCapture: event => {
      if (event.button !== 0 || !composingSearch.current) return;
      // Pointer-down can end composition before clearing; wait for the final release.
      clearingSearch.current = true;
      clearPointer.current?.abort();
      const controller = new AbortController(), button = event.currentTarget, pointerId = event.pointerId;
      clearPointer.current = controller;
      const finish = (canceled: boolean) => {
        controller.abort();
        if (clearPointer.current !== controller) return;
        clearPointer.current = null;
        if (canceled) {
          clearingSearch.current = false;
          if (searchInput.current) changeSearch(searchInput.current.value);
        }
      };
      const release = (pointer: PointerEvent) => {
        if (pointer.pointerId !== pointerId || (pointer.type === 'pointerup' && pointer.button !== 0)) return;
        finish(pointer.type === 'pointercancel' || !button.contains(pointer.target as Node));
      };
      button.ownerDocument.addEventListener('pointerup', release, { capture: true, signal: controller.signal });
      button.ownerDocument.addEventListener('pointercancel', release, { capture: true, signal: controller.signal });
      button.ownerDocument.defaultView?.addEventListener('blur', () => finish(true), { signal: controller.signal });
    },
  };
  return { searchQuery, searchInput, searchClearPress, changeSearch, clearSearch, resetSearch, cancelSearchTimer, composingSearch };
}

export function FilterSearch({ search, label, placeholder, className, maxLength, submitLabel }: {
  search: ReturnType<typeof useFilterSearch>;
  label: string;
  placeholder: string;
  className: string;
  maxLength?: number;
  submitLabel?: string;
}) {
  const { searchQuery, searchInput, searchClearPress, changeSearch, clearSearch, cancelSearchTimer, composingSearch } = search;
  return <SearchField name="q" aria-label={label} variant="secondary" className={className} value={searchQuery} onChange={next => changeSearch(next)} onClear={clearSearch}>
    <Label className="sr-only">{label}</Label>
    <SearchField.Group className="!h-8 !min-h-8">
      {submitLabel ? <Button slot={null} isIconOnly variant="ghost" aria-label={submitLabel}
        className="ms-1 !size-7 !min-h-7 !min-w-7 !p-0" onPress={() => changeSearch(searchQuery, true)}>
        <SearchField.SearchIcon className="!ms-0" />
      </Button> : <SearchField.SearchIcon />}
      <SearchField.Input ref={searchInput} className="min-w-0 !text-xs" placeholder={placeholder} maxLength={maxLength}
        onCompositionStart={() => { cancelSearchTimer(); composingSearch.current = true; }}
        onCompositionEnd={event => { composingSearch.current = false; changeSearch(event.currentTarget.value, true); }}
        onKeyDownCapture={event => {
          // Keep SearchField's key handlers out of IME confirmation/cancellation.
          if ((event.key === 'Enter' || event.key === 'Escape') && (composingSearch.current || event.nativeEvent.isComposing || event.keyCode === 229)) {
            event.stopPropagation();
            return;
          }
          if (event.key === 'Enter') changeSearch(event.currentTarget.value, true);
        }}
      />
      <SearchField.ClearButton {...searchClearPress} />
    </SearchField.Group>
  </SearchField>;
}
