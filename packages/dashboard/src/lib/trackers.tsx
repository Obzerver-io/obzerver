import { ExternalLink } from 'lucide-react';
import { useApi } from './api';

export type Provider = 'github' | 'linear' | 'clickup' | 'trello' | 'jira' | 'azure';
export const PROVIDERS: Provider[] = ['github', 'linear', 'clickup', 'trello', 'jira', 'azure'];
export const PROVIDER_LABEL: Record<Provider, string> = { github: 'GitHub', linear: 'Linear', clickup: 'ClickUp', trello: 'Trello', jira: 'Jira', azure: 'Azure DevOps' };

export interface Ticket { provider: Provider; id: string; key: string; url: string; state: 'open' | 'closed' | 'canceled' | null; syncedAt: number | null }

export interface TrackerSettings {
  github: { repo: string; labels: string[]; token: string; source: 'env' | 'settings' } | null;
  linear: { teamId: string; teamName: string | null; apiKey: string; source: 'env' | 'settings' } | null;
  clickup: { listId: string; listName: string | null; token: string; source: 'env' | 'settings' } | null;
  trello: {
    boardId: string; boardName: string | null; listId: string; listName: string | null; doneListId: string; doneListName: string | null;
    apiKey: string; token: string; source: 'env' | 'settings';
  } | null;
  /** 0.29.0: Obzerver Plus's trackers. */
  jira: { url: string; email: string; project: string; projectName: string | null; issueType: string; labels: string[]; token: string; source: 'env' | 'settings' } | null;
  azure: { org: string; project: string; type: string; token: string; source: 'env' | 'settings' } | null;
  /** Plus trackers that need the license on this server: shown locked. */
  locked: Provider[];
  autoCreate: Provider | null;
  webhooks: { github: { path: string; secret: string }; linear: { path: string; secretSet: boolean } };
}

/** Connected trackers (for "Create in …" buttons). */
export function useTrackers(deps: unknown[] = []) {
  const { data, reload } = useApi<TrackerSettings>('/api/settings/trackers', deps);
  const connected = PROVIDERS.filter((p) => data?.[p]);
  return { settings: data, connected, reload };
}

const STATE: Record<string, { label: string; color: string }> = {
  open: { label: 'open', color: '#5fd38a' }, closed: { label: 'closed', color: '#a78bfa' }, canceled: { label: 'canceled', color: '#82829a' },
};

/** "GitHub #12 · open ↗" linking out to the ticket. */
export function TicketBadge({ ticket, compact = false }: { ticket: Ticket; compact?: boolean }) {
  const st = ticket.state ? STATE[ticket.state] : null;
  return (
    <a href={ticket.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}
      className="inline-flex items-center gap-1.5 rounded-md border border-line px-2 py-0.5 text-[12px] hover:border-ink2 hover:text-ink whitespace-nowrap">
      {!compact && <span className="text-mute">{PROVIDER_LABEL[ticket.provider]}</span>}
      <span className="mono">{ticket.key}</span>
      {st && <span className="inline-flex items-center gap-1 text-mute"><span className="w-1.5 h-1.5 rounded-full" style={{ background: st.color }} />{st.label}</span>}
      <ExternalLink size={11} className="text-mute" />
    </a>
  );
}
