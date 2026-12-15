import { useMode } from '../lib/mode';
import SimpleAi from '../pages/simple/Ai';
// Features (0.24.0): parts of Obzerver that not every project uses (SQL Server, LLM calls), each declaring what it
// adds to the dashboard: its sidebar item and pages, cards on Settings, Usage and Connect an app. Shown once the
// project uses the feature (/api/meta's `uses`), and while you are on its page; Connect an app always lists them.
import type { ComponentType } from 'react';
import { Link } from 'react-router-dom';
import { Sparkles, Server, Database, ArrowRight, Layers, type LucideIcon } from 'lucide-react';
import LlmCalls from '../pages/LlmCalls';
import SqlServer from '../pages/SqlServer';
import Iis from '../pages/Iis';
import { LlmPricesCard, LlmContentCard } from '../components/LlmPrices';
import { LlmBudgetCard } from '../components/LlmBudget';
import { LlmBillingCard } from '../components/LlmBilling';
import { Card } from '../components/ui';
import { useLinkQS } from '../lib/ctx';
import { plusOnly } from '../lib/plus';
export { hasPlus, plusOnly } from '../lib/plus';

export type FeatureId = 'llm' | 'sqlserver' | 'iis';

export interface DashboardFeature {
  id: FeatureId;
  /** 0.28.1: part of Obzerver Plus: shown only when the server has it (the package and a valid license), with a Plus tag. */
  plus?: boolean;
  nav: { to: string; label: string; Icon: LucideIcon; group: 'Activity' | 'Diagnose' | 'Runtime'; after: string };
  routes: Array<{ path: string; Page: ComponentType }>;
  settingsCards?: ComponentType[];
  usageCards?: ComponentType[];
  /** On Connect an app, used or not: how to start. */
  setupCard?: ComponentType;
}

function SqlServerSetup() {
  const link = useLinkQS();
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Database size={14} className="text-mute" />Databases</span>} sub="what the database itself sees, beside the apps' queries">
      <div className="flex flex-col gap-2 text-[12.5px]">
        <Link to={link('/sqlserver')} className="flex items-center gap-3 rounded-md border border-line px-3 py-2.5 hover:border-line2 group">
          <div className="flex-1"><div className="text-ink font-medium">SQL Server</div><div className="text-mute">Blocking, deadlocks and wait stats, read with a read-only login, each session tied to its request.</div></div>
          <ArrowRight size={14} className="text-mute group-hover:translate-x-0.5 transition-transform" />
        </Link>
        <div className="text-mute">PostgreSQL and MySQL are next. Their queries are already traced from the apps.</div>
      </div>
    </Card>
  );
}

function IisSetup() {
  const link = useLinkQS();
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Layers size={14} className="text-mute" />Windows servers</span>} sub="what IIS sees around your .NET apps">
      <div className="flex flex-col gap-2 text-[12.5px]">
        <Link to={link('/iis')} className="flex items-center gap-3 rounded-md border border-line px-3 py-2.5 hover:border-line2 group">
          <div className="flex-1"><div className="text-ink font-medium">IIS</div><div className="text-mute">Application pools and why they recycled or crashed, each site's request queue, and the 503s HTTP.sys sent, from the OpenTelemetry Collector on each server.</div></div>
          <ArrowRight size={14} className="text-mute group-hover:translate-x-0.5 transition-transform" />
        </Link>
      </div>
    </Card>
  );
}

function LlmSetup() {
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Sparkles size={14} className="text-mute" />LLM calls</span>} sub="a plugin, for apps that call LLMs">
      <div className="flex flex-col gap-2 text-[12.5px] text-ink2">
        <div>Calls to <b className="text-ink">OpenAI, Anthropic, Google</b> and OpenAI-compatible APIs, with each call's conversation, tokens, cost and time to first token, in the trace of the request that made it, plus who spends what and leaks of secrets into prompts. With Plus: what the providers billed, and budgets.</div>
        <ul className="list-disc pl-5 flex flex-col gap-1">
          <li><b className="text-ink">Node.js:</b> <span className="mono text-ink">npm i @obzerver/plugin-llm</span> next to <span className="mono">@obzerver/node</span>. It loads on its own: openai, @anthropic-ai/sdk, @google/genai and the Vercel AI SDK are recorded with nothing else to change.</li>
          <li><b className="text-ink">Other languages:</b> OpenTelemetry spans with <span className="mono">gen_ai.*</span> attributes (Python, .NET and Java instrumentations).</li>
        </ul>
        <div className="text-mute">LLM calls appears in the sidebar with the first call.</div>
      </div>
    </Card>
  );
}

export const FEATURES: DashboardFeature[] = [
  {
    id: 'sqlserver', plus: true,
    nav: { to: '/sqlserver', label: 'SQL Server', Icon: Server, group: 'Diagnose', after: '/queries' },
    routes: [{ path: 'sqlserver', Page: SqlServer }, { path: 'sqlserver/:tab', Page: SqlServer }],
    setupCard: SqlServerSetup,
  },
  {
    id: 'iis', plus: true,
    nav: { to: '/iis', label: 'IIS', Icon: Layers, group: 'Runtime', after: '/profiler' },
    routes: [{ path: 'iis', Page: Iis }, { path: 'iis/:tab', Page: Iis }],
    setupCard: IisSetup,
  },
  {
    id: 'llm',
    nav: { to: '/llm', label: 'LLM calls', Icon: Sparkles, group: 'Activity', after: '/traces' },
    routes: [{ path: 'llm', Page: LlmPage }, { path: 'llm/:tab', Page: LlmCalls }],
    settingsCards: [LlmPricesCard, plusOnly('llm-costs', LlmBillingCard), LlmContentCard],
    usageCards: [plusOnly('llm-costs', LlmBudgetCard)],
    setupCard: LlmSetup,
  },
];

/** The project uses it (unknown counts as used: an older server, or meta not loaded yet). */
/** 0.30.5: /llm is the plain AI page in Simple mode, LLM calls in Advanced. */
function LlmPage() { return useMode().mode === 'simple' ? <SimpleAi /> : <LlmCalls />; }

export const usedBy = (uses: Partial<Record<FeatureId, boolean>> | undefined, id: FeatureId): boolean => !uses || uses[id] !== false;
/** 0.28.1: a Plus feature is there only when the server has it; Free features always are. */
export const available = (meta: { plus?: { features: string[] } } | null | undefined, f: { id: string; plus?: boolean }): boolean => !f.plus || !!meta?.plus?.features.includes(f.id);
/** A Plus-only feature's id, if `id` is one (for the Plus tag). */
export const isPlusFeature = (id: string | undefined): boolean => !!id && FEATURES.some((f) => f.id === id && f.plus);
