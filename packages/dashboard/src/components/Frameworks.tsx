import { useWin } from '../lib/ctx';
import { Select } from './form';

/** What the SDK detected an app runs on: "express@5" → Express 5, "pg" → PostgreSQL. */
const LIB: Record<string, string> = { pg: 'PostgreSQL', mysql2: 'MySQL', ioredis: 'Redis', bullmq: 'BullMQ', 'node-cron': 'cron', cron: 'cron', pino: 'pino', winston: 'Winston', grpc: 'gRPC', mongodb: 'MongoDB', prisma: 'Prisma', drizzle: 'Drizzle', postgres: 'postgres.js', 'better-sqlite3': 'SQLite', libsql: 'Turso', neon: 'Neon', planetscale: 'PlanetScale', tedious: 'SQL Server', trpc: 'tRPC', graphql: 'GraphQL' };
const WEB: Record<string, { label: string; color: string; bg: string }> = {
  express: { label: 'Express', color: '#f4f4f8', bg: 'rgba(244, 244, 248, .1)' },
  fastify: { label: 'Fastify', color: '#8fd3ff', bg: 'rgba(143, 211, 255, .12)' },
  aspnetcore: { label: 'ASP.NET Core', color: '#c3a6ff', bg: 'rgba(195, 166, 255, .12)' },
  nextjs: { label: 'Next.js', color: '#f4f4f8', bg: 'rgba(244, 244, 248, .1)' },
};

export function frameworkLabel(f: string): { label: string; web: boolean } {
  const [name, major] = f.split('@');
  if (WEB[name]) return { label: `${WEB[name].label}${major && major !== '?' ? ` ${major}` : ''}`, web: true };
  return { label: LIB[name] ?? name, web: false };
}

/** The web framework(s) as text, for places that can't hold a badge (a <Select> option). */
export function webFrameworkText(frameworks: string[]): string {
  return frameworks.filter((f) => WEB[f.split('@')[0]]).map((f) => frameworkLabel(f).label).join(', ');
}

/** Badges: the web framework stands out, the libraries it uses are quieter. `web` shows only the framework. */
export function FrameworkBadges({ frameworks, web = false, className = '' }: { frameworks: string[]; web?: boolean; className?: string }) {
  const seen = new Set<string>();
  const items = frameworks.map((f) => ({ f, ...frameworkLabel(f) }))
    .filter((x) => (web ? x.web : true) && !seen.has(x.label) && (seen.add(x.label), true))
    .sort((a, b) => Number(b.web) - Number(a.web));
  if (!items.length) return null;
  return (
    <span className={`inline-flex flex-wrap items-center gap-1 ${className}`}>
      {items.map((x) => {
        const s = WEB[x.f.split('@')[0]];
        return (
          <span key={x.label} className="text-[10.5px] font-semibold leading-none px-1.5 py-[3px] rounded whitespace-nowrap"
            style={s ? { color: s.color, background: s.bg } : { color: '#9a9ab0', background: 'rgba(154, 154, 176, .1)', fontWeight: 500 }}
            title={`Detected by the SDK: ${x.f}`}>{x.label}</span>
        );
      })}
    </span>
  );
}

/** Badges for one app, looked up by id. */
export function AppFrameworks({ app, web, className }: { app: string; web?: boolean; className?: string }) {
  const win = useWin();
  const s = win.meta?.services.find((x) => x.id === app);
  return s ? <FrameworkBadges frameworks={s.frameworks} web={web} className={className} /> : null;
}
