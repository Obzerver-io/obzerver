import { useWin } from '../lib/ctx';
import { Select } from './form';

/** A colour per kind of environment, so production is never mistaken for staging. */
export function envColor(env: string): string {
  const e = env.toLowerCase();
  if (/^(prod|production|live|prd)$/.test(e)) return '#3ccf7a';
  if (/^(stag|staging|stage|preprod|pre-prod|uat|qa|test|testing)$/.test(e)) return '#f5c04e';
  if (/^(dev|development|local|sandbox|preview)$/.test(e)) return '#7fb2f0';
  return '#a3a3b8';
}

/** The environment filter, next to the app picker. Hidden until apps report more than one environment. */
export function EnvPicker({ className = '', tall, short }: { className?: string; tall?: boolean; short?: boolean }) {
  const win = useWin();
  const envs = win.meta?.environments ?? [];
  if (envs.length < 2 && !win.env) return null;
  return (
    <div className={`relative shrink-0 ${className}`}>
      <span className="absolute left-2.5 top-1/2 -translate-y-1/2 w-2 h-2 rounded-full pointer-events-none" style={{ background: win.env ? envColor(win.env) : 'transparent', border: win.env ? 'none' : '1.5px solid #5c5c70' }} />
      <Select className={`select !pl-6 ${tall ? 'h-8' : ''}`} value={win.env} onChange={(e) => win.setEnv(e.target.value)} aria-label="Environment" title="Environment">
        <option value="">{short ? 'All envs' : 'All environments'}</option>
        {envs.map((e) => <option key={e.id} value={e.id}>{e.id}</option>)}
        {win.env && !envs.some((e) => e.id === win.env) && <option value={win.env}>{win.env}</option>}
      </Select>
    </div>
  );
}

/** Apps to offer in the app picker: those reporting from the chosen environment. */
export function useAppsInEnv() {
  const win = useWin();
  const all = win.meta?.services ?? [];
  if (!win.env) return all;
  const ids = new Set(win.meta?.environments?.find((e) => e.id === win.env)?.services ?? []);
  return all.filter((s) => ids.has(s.id));
}
