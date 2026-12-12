// 0.28.1: what the server's Obzerver Plus has turned on, for showing Plus cards only where they work.
import type { ComponentType } from 'react';
import { useWin, useLinkQS } from './ctx';
import { enc, tenantLink } from './format';

/** A Plus feature the server has turned on: its cards show only then. */
export const hasPlus = (meta: { plus?: { features: string[] } } | null | undefined, id: string): boolean => !!meta?.plus?.features.includes(id);

/** A component shown only when the server has that Plus feature. */
export function plusOnly<P extends object>(id: string, C: ComponentType<P>): ComponentType<P> {
  const W = (props: P) => { const { meta } = useWin(); return hasPlus(meta, id) ? <C {...props} /> : null; };
  W.displayName = `PlusOnly(${C.displayName ?? C.name})`;
  return W;
}

/** Where a tenant's name leads: its page with Plus (tenant pages), else the dashboard narrowed to it (Free). */
export function useTenantHref(): (name: string, guessed?: boolean) => string {
  const { meta } = useWin();
  const link = useLinkQS();
  return (name, guessed) => {
    if (hasPlus(meta, 'tenants')) return link(tenantLink(name, guessed));
    const l = link('/');
    return `${l}${l.includes('?') ? '&' : '?'}tenant=${enc(name)}${guessed ? '&tenantGuessed=1' : ''}`;
  };
}

/** The server has a valid Plus license (for what Plus turns on inside Obzerver itself: redaction rules, AI governance). */
export const plusTier = (meta: { plus?: { tier: string } } | null | undefined): boolean => meta?.plus?.tier === 'plus';
