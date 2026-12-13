// 0.28.3: screen sizes. Phones (< 640px) get lists as cards; below 1024px the sidebar is a drawer (Layout).
import { useEffect, useState } from 'react';

export function useMedia(query: string): boolean {
  const [m, setM] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(query).matches);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = () => setM(mq.matches);
    on(); mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return m;
}

export const PHONE = '(max-width: 639px)';
export const usePhone = () => useMedia(PHONE);
