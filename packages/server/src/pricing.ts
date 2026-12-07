// LLM prices (0.23.0): what a call cost, from its tokens. A built-in table of the providers' published list prices
// (USD per million tokens, standard tier, as of December 2026), matched by model name, with overrides per project
// (Settings, 0.23.1) for negotiated prices, fine-tuned and self-hosted models. A model not in either is counted
// without a cost, never guessed.
import { getSetting, type Db } from './db.js';

export interface Price {
  /** USD per million tokens. */
  input: number; output: number;
  /** Cached input read (default: input), and written to the cache (default: input; Anthropic charges more). */
  cacheRead?: number; cacheWrite?: number;
  /** 0.24.1: cache written for an hour (Anthropic). Default: twice the input price, Anthropic's rule. */
  cacheWrite1h?: number;
  /** Above this many input tokens a longer-context rate applies (Gemini Pro, GPT-5.5, Claude Haiku 5.5). */
  long?: { over: number; input: number; output: number; cacheRead?: number; cacheWrite?: number };
}

export const PRICES_AS_OF = '2026-12-06';

/** Keys are model names as the APIs take them; a dated or suffixed name ("claude-haiku-4-5-20251001") matches its key. */
export const BUILT_IN_PRICES: Record<string, Price> = {
  // Anthropic (cache write: 5-minute writes)
  'claude-fable-5-2': { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 },
  'claude-mythos-5-2': { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01, long: { over: 100000, input: 0.5, output: 2.5, cacheWrite: 0.625, cacheRead: 0.05 } },
  'claude-fable-5-1': { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 0.25 },
  'claude-mythos-5-1': { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 0.25 },
  'claude-fable-5': { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 },
  'claude-mythos-5': { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 },
  'claude-opus-5': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-6': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-5': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-1': { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
  'claude-opus-4': { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
  'claude-sonnet-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-sonnet-4': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
  // OpenAI (short-context rates; cache writes: 30-minute)
  'gpt-6.2-astra': { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  'gpt-6.2-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'gpt-6-astra': { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  'gpt-6.1-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'gpt-6.1-terra': { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  'gpt-6-luna': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'gpt-6-sol': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'gpt-5.6-sol': { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
  'gpt-5.6-terra': { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 },
  'gpt-5.6-luna': { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
  'gpt-5.5': { input: 5, output: 30, cacheRead: 0.5 },
  'gpt-5.5-pro': { input: 30, output: 180 },
  'gpt-5.4': { input: 2.5, output: 15, cacheRead: 0.25 },
  'gpt-5.4-pro': { input: 30, output: 180 },
  'gpt-5.4-mini': { input: 0.75, output: 4.5, cacheRead: 0.075 },
  'gpt-5.4-nano': { input: 0.2, output: 1.25, cacheRead: 0.02 },
  'gpt-5.2': { input: 1.75, output: 14, cacheRead: 0.175 },
  'gpt-5.2-pro': { input: 21, output: 168 },
  'gpt-5.1': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gpt-5': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gpt-5-mini': { input: 0.25, output: 2, cacheRead: 0.025 },
  'gpt-5-nano': { input: 0.05, output: 0.4, cacheRead: 0.005 },
  'gpt-5-pro': { input: 15, output: 120 },
  'gpt-4.1': { input: 2, output: 8, cacheRead: 0.5 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1 },
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075 },
  'o3-pro': { input: 20, output: 80 },
  'o3': { input: 2, output: 8, cacheRead: 0.5 },
  'text-embedding-3-small': { input: 0.02, output: 0 },
  'text-embedding-3-large': { input: 0.13, output: 0 },
  // Google (text input; output includes thinking)
  'gemini-3.5-flash': { input: 1.5, output: 9, cacheRead: 0.15 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.5, cacheRead: 0.025 },
  'gemini-3.1-pro-preview': { input: 2, output: 12, cacheRead: 0.2, long: { over: 200000, input: 4, output: 18, cacheRead: 0.4 } },
  'gemini-3-flash-preview': { input: 0.5, output: 3, cacheRead: 0.05 },
  'gemini-2.5-pro': { input: 1.25, output: 10, cacheRead: 0.125, long: { over: 200000, input: 2.5, output: 15, cacheRead: 0.25 } },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.03 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4, cacheRead: 0.01 },
  'gemini-embedding-001': { input: 0.15, output: 0 },
  'gemini-embedding-2': { input: 0.2, output: 0 },
};

/** "openai/gpt-4o" (OpenRouter), "models/gemini-2.5-flash", "anthropic.claude-…": the model's own name. */
export const canonicalModel = (m: string): string => m.trim().toLowerCase().replace(/^models\//, '').replace(/^[a-z0-9-]+\//, '').replace(/^(?:us|eu|apac|global|jp|au|ca|us-gov)\.anthropic\.|^anthropic\./, '').replace(/-v\d+:\d+$/, '');

/** What may follow a model's name and still be that model: a date or version snapshot (claude-sonnet-5-5-20261001,
 *  gpt-5.5-2026-11-12, gemini-3-pro-preview-11-2026, @20261001, -latest, -001). Not another word: gpt-5.5-mini is a
 *  different model from gpt-5.5, and stays unpriced rather than priced wrong. */
const SNAPSHOT = /^(?:[-@](?:\d{4}-?\d{2}-?\d{2}|\d{2,8}|latest|v\d+(?:\.\d+)*|preview(?:-\d{2}-\d{2,4})?|exp(?:-\d{2,4}(?:-\d{2})?)?))+$/;

/** The price for a model: an override first, then the longest built-in name it is, or is plus a snapshot suffix. */
export function priceOf(model: string | null | undefined, overrides: Record<string, Price> = {}): { key: string; price: Price; source: 'override' | 'built-in' } | null {
  if (!model) return null;
  const m = canonicalModel(model);
  const pick = (table: Record<string, Price>): string | null => {
    let best: string | null = null;
    for (const k of Object.keys(table)) {
      const key = k.toLowerCase();
      if ((m === key || (m.startsWith(key) && SNAPSHOT.test(m.slice(key.length)))) && (!best || key.length > best.length)) best = k;
    }
    return best;
  };
  const o = pick(overrides);
  if (o) return { key: o, price: overrides[o], source: 'override' };
  const b = pick(BUILT_IN_PRICES);
  return b ? { key: b, price: BUILT_IN_PRICES[b], source: 'built-in' } : null;
}

export interface Usage { inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null; cacheWrite1hTokens?: number | null }

/** USD for a call; null when the model has no price or no token counts. inputTokens includes cached tokens. */
export function costOf(price: Price | null | undefined, u: Usage): number | null {
  if (!price || (u.inputTokens == null && u.outputTokens == null)) return null;
  const input = u.inputTokens ?? 0, read = Math.min(u.cacheReadTokens ?? 0, input), write = Math.min(u.cacheWriteTokens ?? 0, input - read);
  // Of the writes, those kept for an hour (Anthropic) cost more than the five-minute ones.
  const write1h = Math.min(u.cacheWrite1hTokens ?? 0, write);
  const p = price.long && input > price.long.over ? { ...price, ...price.long } : price;
  const usd = ((input - read - write) * p.input + read * (p.cacheRead ?? p.input) + (write - write1h) * (p.cacheWrite ?? p.input) + write1h * (p.cacheWrite1h ?? p.input * 2)
    + (u.outputTokens ?? 0) * p.output) / 1e6;
  return Math.round(usd * 1e8) / 1e8;
}

/** This project's price overrides (Settings). */
export function overridesOf(db: Db): Record<string, Price> {
  const v = getSetting(db, 'llm_prices');
  try { return v ? JSON.parse(v) as Record<string, Price> : {}; } catch { return {}; }
}
