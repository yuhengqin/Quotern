import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export function useNarrowSettings(selected: string) {
  const [media] = useState(() => window.matchMedia('(max-width: 639px)'));
  const [narrow, setNarrow] = useState(media.matches);

  useEffect(() => {
    const update = () => setNarrow(media.matches);
    media.addEventListener('change', update);
    update();
    return () => media.removeEventListener('change', update);
  }, [media]);

  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (narrow) listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [narrow, selected]);
  return { narrow, listRef };
}
