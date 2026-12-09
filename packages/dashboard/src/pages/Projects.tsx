import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FolderKanban, Plus, Pencil, Trash2, ArrowRight } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { useCan } from '../lib/auth';

import { Card, Spinner, ErrorBox, PageHeader, DataTable, Modal, Field, CopyButton, StateTag, Ago } from '../components/ui';
import { projectHref, type ProjectInfo } from '../components/ProjectSwitcher';
import { Input } from '../components/form';
import { confirmTyped } from '../components/feedback';

export default function Projects() {
  const [sp, setSp] = useSearchParams();
  const nav = useNavigate();
  const { data, error, reload } = useApi<ProjectInfo[]>('/api/projects');
  const [creating, setCreating] = useState(sp.get('new') === '1');
  const [created, setCreated] = useState<(ProjectInfo & { ingestKey: string }) | null>(null);
  const [renaming, setRenaming] = useState<ProjectInfo | null>(null);
  const current = sp.get('project') || 'default';
  // 0.27.1: only owners create, rename and delete projects.
  const manage = useCan()('projects.manage');
  const closeNew = () => { setCreating(false); if (sp.get('new')) { const n = new URLSearchParams(sp); n.delete('new'); setSp(n, { replace: true }); } };
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<FolderKanban size={18} className="text-brand" />} title="Projects"
        sub="Each project has its own apps, ingest keys, alerts, SLOs, issues, status pages, integrations and MCP token. Nothing is shared between projects."
        right={manage && <button className="btn btn-primary" onClick={() => setCreating(true)}><Plus size={14} />New project</button>} />
      <Card pad={false}>
        <DataTable rows={data} cols={[
          { key: 'n', label: 'Project', render: (p: ProjectInfo) => (
            <div className="flex items-center gap-2">
              <span className="font-medium">{p.name}</span>
              {p.isDefault && <span className="pill">default</span>}
              {p.slug === current && <StateTag kind="good">current</StateTag>}
            </div>) },
          { key: 's', label: 'Slug', render: (p: ProjectInfo) => <span className="mono text-ink2">{p.slug}</span> },
          { key: 'a', label: 'Apps', num: true, render: (p: ProjectInfo) => p.apps },
          { key: 'l', label: 'Last data', render: (p: ProjectInfo) => <span className="text-ink2">{p.lastSeen ? <Ago ts={p.lastSeen} /> : '—'}</span> },
          { key: 'x', label: '', render: (p: ProjectInfo) => (
            <div className="flex justify-end gap-1">
              {p.slug !== current && <button className="btn h-7" onClick={() => nav(projectHref(p.slug, '/', sp))}>Open<ArrowRight size={12} /></button>}
              {manage && <button className="btn btn-ghost h-7 px-2" title="Rename" onClick={() => setRenaming(p)}><Pencil size={13} /></button>}
              {manage && !p.isDefault && <button className="btn btn-ghost h-7 px-2 text-[#ff8a8a]" title="Delete" onClick={async () => {
                if (!(await confirmTyped(`Delete "${p.name}"? All of its data goes with it: apps, alerts, issues, status pages and keys. This cannot be undone.`, p.slug, { confirmLabel: 'Delete project' }))) return;
                await api(`/api/projects/${p.slug}`, { method: 'DELETE' });
                if (p.slug === current) nav(projectHref('default', '/projects', sp)); else reload();
              }}><Trash2 size={13} /></button>}
            </div>) },
        ]} />
      </Card>
      {creating && manage && <NewProject onClose={closeNew} onCreated={(p) => { closeNew(); setCreated(p); reload(); }} />}
      {created && <Created project={created} onClose={() => setCreated(null)} onOpen={() => { setCreated(null); nav(projectHref(created.slug, '/setup', sp)); }} />}
      {renaming && <Rename project={renaming} onClose={() => setRenaming(null)} onSaved={() => { setRenaming(null); reload(); }} />}
    </div>
  );
}

function NewProject({ onClose, onCreated }: { onClose: () => void; onCreated: (p: ProjectInfo & { ingestKey: string }) => void }) {
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  return (
    <Modal open title="New project" onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={async (e) => {
        e.preventDefault();
        try { onCreated(await api('/api/projects', { method: 'POST', json: { name } })); } catch (x) { setErr((x as Error).message); }
      }}>
        <Field label="Name" hint="a product, a client or a team"><Input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Shop" /></Field>
        {err && <div className="text-[12.5px] text-[#ff8a8a]">{err}</div>}
        <div className="flex justify-end gap-2"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={!name.trim()}>Create</button></div>
      </form>
    </Modal>
  );
}

function Created({ project, onClose, onOpen }: { project: ProjectInfo & { ingestKey: string }; onClose: () => void; onOpen: () => void }) {
  const cmd = `OBZERVER_KEY=${project.ingestKey} OBZERVER_ENDPOINT=${window.location.origin} \\\n  node --import @obzerver/node/register server.js`;
  return (
    <Modal open title={`"${project.name}" is ready`} onClose={onClose}>
      <div className="flex flex-col gap-3 text-[13px]">
        <div className="text-ink2">Apps that send data with this project's ingest key show up only here.</div>
        <div>
          <div className="flex items-center justify-between mb-1"><span className="text-ink2 text-[12px]">Ingest key</span><CopyButton text={project.ingestKey} className="btn h-6 text-[11px]" /></div>
          <div className="code">{project.ingestKey}</div>
        </div>
        <div>
          <div className="flex items-center justify-between mb-1"><span className="text-ink2 text-[12px]">Start an app with it</span><CopyButton text={cmd} className="btn h-6 text-[11px]" /></div>
          <div className="code">{cmd}</div>
        </div>
        <div className="flex justify-end gap-2"><button className="btn" onClick={onClose}>Stay here</button><button className="btn btn-primary" onClick={onOpen}>Open project setup<ArrowRight size={13} /></button></div>
      </div>
    </Modal>
  );
}

function Rename({ project, onClose, onSaved }: { project: ProjectInfo; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(project.name);
  const [err, setErr] = useState('');
  return (
    <Modal open title="Rename project" onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={async (e) => {
        e.preventDefault();
        try { await api(`/api/projects/${project.slug}`, { method: 'PATCH', json: { name } }); onSaved(); } catch (x) { setErr((x as Error).message); }
      }}>
        <Field label="Name" hint={<>the slug <span className="mono">{project.slug}</span> stays, so links and keys keep working</>}><Input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} /></Field>
        {err && <div className="text-[12.5px] text-[#ff8a8a]">{err}</div>}
        <div className="flex justify-end gap-2"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={!name.trim()}>Save</button></div>
      </form>
    </Modal>
  );
}

