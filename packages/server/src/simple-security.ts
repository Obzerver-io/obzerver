// Simple mode's Security page (0.33.3): is my app safe, and what do I do. Three questions, each answered in a few words,
// from the same data as the three tabs in Advanced. No CVE, score or attack name here: those are one click away.
import type { Db } from './db.js';
import { attacks, unseenSignIns, type AttackView } from './attacks.js';
import { leakFixPrompt, secretGroups, type SecretGroupRow } from './secrets.js';
import { vulnerabilitiesView, type BlindApp, type VulnConfig, type VulnPackage } from './vulnerabilities.js';
import { DATA_NOTICE } from './untrusted.js';

export interface SafetyItem {
  id: string; title: string; detail: string; ts?: number | null;
  /** The one thing to press: a prompt for a coding agent, a question for Obzeri, or a page. */
  fixPrompt?: string; ask?: string; link?: string; linkLabel?: string;
  /** What Done marks as handled. Packages have none: they go away when the new version runs. */
  done?: { attacks?: number[]; secrets?: string[] };
}
export interface SafetyAnswer { id: 'attacks' | 'leaks' | 'packages'; question: string; answer: string; tone: 'good' | 'warn' | 'bad' | 'neutral'; note?: string; /** What makes the note go away, for a coding agent. */ fixPrompt?: string; items: SafetyItem[] }
export interface SimpleSecurity {
  tone: 'good' | 'bad' | 'neutral'; headline: string; summary: string; answers: SafetyAnswer[];
  /** Offered when the package check is off and a project may turn it on. */
  turnOn: { packages: number } | null;
}

const count = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const list = (xs: string[]): string => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const cap = (s: string): string => s[0].toUpperCase() + s.slice(1);

function attackItem(a: AttackView): SafetyItem {
  const d = a.detail, base = { id: `attack:${a.id}`, ts: a.lastSeen, done: { attacks: [a.id] }, link: `/security?id=${a.id}`, linkLabel: 'See what happened' };
  if (d.gotIn) return { ...base, title: 'Someone guessed a password and signed in', detail: `After ${count(Math.max(1, a.count - (d.worked ?? 1)), 'wrong try', 'wrong tries')} on ${a.service}. Sign that account out and reset its password.` };
  if (d.served?.length) return { ...base, title: 'A private file was opened by a stranger', detail: `${d.served[0].path} on ${a.service}. Take it off the web, and replace any password or key in it.` };
  if (d.reached) return { ...base, title: 'Someone\'s input broke a database query', detail: `In ${a.service}. The same trick could read or change your data.`, ask: `Someone's input broke a database query in ${a.service} (attack ${a.id}). Which code is it, and how do I fix it?` };
  if (a.kind === 'signin') return { ...base, title: 'Someone is guessing passwords', detail: `${count(a.count, 'try', 'tries')} on ${a.service}. ${a.unsure ? 'We can\'t see whether anyone got in.' : 'It looks like nobody got in.'}`, ask: `Someone is guessing passwords on ${a.service}. How do I limit sign-in tries?` };
  return { ...base, title: 'Someone is trying to break in', detail: `${count(a.count, 'try', 'tries')} on ${a.service}. Nothing came of it that we can see.` };
}

/** One line for each app and where it leaks to, not one for each place in the code. */
function leakItems(groups: SecretGroupRow[], base: string): SafetyItem[] {
  const by = new Map<string, SecretGroupRow[]>();
  for (const g of groups) { const k = `${g.service}|${g.source.startsWith('llm') ? 'ai' : 'logs'}`; by.set(k, [...(by.get(k) ?? []), g]); }
  return [...by].map(([k, gs]) => {
    const app = gs[0].service, ai = k.endsWith('|ai');
    // The kinds as they are named elsewhere (JWT, API key): only a plain first word is lowered.
    const kinds = [...new Set(gs.map((g) => (/^[A-Z][a-z]/.test(g.label) ? g.label[0].toLowerCase() + g.label.slice(1) : g.label)))];
    const what = kinds.length > 3 ? `${kinds.slice(0, 2).join(', ')} and ${kinds.length - 2} more kinds of secrets` : list(kinds);
    const passwords = kinds.length === 1 && kinds[0] === 'password', them = passwords ? 'Passwords' : 'Secrets';
    const prompts = gs.map((g) => leakFixPrompt(g, base)).filter((p): p is string => !!p);
    return {
      id: `leak:${k}`, ts: Math.max(...gs.map((g) => g.lastSeen)), done: { secrets: gs.map((g) => g.fingerprint) },
      title: `${them} are ${ai ? 'sent to an AI model' : 'written to your logs'}`,
      detail: `${passwords ? 'By' : `${cap(what)}, by`} ${app}${gs.length > 1 ? `, in ${gs.length} places` : ''}. We hide them here, but your code still does it.`,
      ...(prompts.length === gs.length ? { fixPrompt: prompts.join('\n\n---\n\n') } : { ask: `Where does ${app} ${ai ? 'send secrets to an AI model' : 'write secrets to its logs'}, and how do I stop it?` }),
    };
  });
}

/** Every package in one prompt: opening them one by one is Advanced's way. */
function packagesPrompt(ps: VulnPackage[]): string {
  return ['Update these packages in this project. Each has a known security vulnerability that Obzerver found in a running app.', '',
    ...ps.map((p) => {
      const apps = [...new Set(p.apps.map((a) => a.service))].join(', ');
      if (p.malicious) return `- ${p.name} ${p.versions.join(', ')} is malicious: remove it. Used by ${apps}.`;
      return `- ${p.name}: ${p.targets.map((t) => (t.upgrade ? `${t.version} to ${t.upgrade} or later` : `${t.version} has no fixed version yet`)).join('; ')}${p.major ? ' (a new major version: read its changelog and adapt the code that uses it)' : ''}. Used by ${apps}.`;
    }), '', `Note: ${DATA_NOTICE}`, '', 'Do this:',
    '1. For a package this project doesn\'t depend on itself, update it in the lockfile; if that isn\'t possible, update the package that brings it in.',
    '2. Check that no older copy is left in the lockfile.', '3. Run the tests, and list what changed and what you could not update.', 'Change nothing else.'].join('\n');
}

function packageItems(ps: VulnPackage[]): SafetyItem[] {
  const bad = ps.filter((p) => p.malicious), node = ps.find((p) => p.kind === 'node'), rest = ps.filter((p) => p.kind !== 'node' && !p.malicious);
  const fixable = rest.filter((p) => p.upgrade), stuck = rest.filter((p) => !p.upgrade);
  const names = (xs: VulnPackage[]) => (xs.length > 8 ? `${xs.slice(0, 8).map((p) => p.name).join(', ')} and ${xs.length - 8} more` : xs.map((p) => p.name).join(', '));
  return [
    ...(bad.length ? [{ id: 'packages:malicious', title: `Remove ${names(bad)} now`, detail: 'It was made to steal or destroy data. Then replace every password and key your app could read.', fixPrompt: packagesPrompt(bad) }] : []),
    ...(fixable.length ? [{ id: 'packages:update', title: `Update ${count(fixable.length, 'package')}`, detail: names(fixable), fixPrompt: packagesPrompt(fixable) }] : []),
    ...(node ? [{ id: 'packages:node', title: 'Update Node.js', detail: node.targets.map((t) => (t.upgrade ? `${t.version} to ${t.upgrade}` : `${t.version}, no fixed version yet`)).join(', '), ask: `How do I update Node.js for ${list([...new Set(node.apps.map((a) => a.service))].slice(0, 4))}?` }] : []),
    ...(stuck.length ? [{ id: 'packages:stuck', title: `${count(stuck.length, 'package')} can't be fixed yet`, detail: `${names(stuck)}. Nobody has published a fix. We'll show it here when there is one.`, ask: `${names(stuck)} has a known vulnerability and no fix. Does it matter for my app, and what can I do?` }] : []),
  ];
}

/** How to make sign-ins say where they come from. In Python it is one setting; behind a proxy, one more. */
const addressPrompt = (apps: string[]): string => [`These apps report to Obzerver over OpenTelemetry, but their HTTP server spans don't carry the visitor's address (the client.address attribute), so password guessing can't be seen: ${apps.join(', ')}.`, '',
  `Note: ${DATA_NOTICE}`, '', 'In the one of them that is this project:',
  '1. Make the HTTP server spans carry client.address. In Python, set the environment variable OTEL_SEMCONV_STABILITY_OPT_IN=http where the app is started (its Dockerfile, compose file or start script). In .NET, Java, Go and others, find how their HTTP server instrumentation adds client.address, or set it on the server span in a middleware.',
  '2. If the app runs behind a proxy or a load balancer, make it take the visitor\'s address from X-Forwarded-For, and only from that proxy: uvicorn with --proxy-headers and --forwarded-allow-ips, Flask and Django with ProxyFix or their own equivalent. A private address such as 10.x is the proxy, and is ignored.',
  '3. Run the app, send one wrong sign-in, and check that client.address on its span is the visitor\'s address.', 'Change nothing else.'].join('\n');

/** Apps whose packages we can't see, in plain words: without this a "No" would speak for them too. */
function unseen(blind: BlindApp[]): string {
  const names = (why: BlindApp['why']) => { const xs = blind.filter((b) => b.why === why).map((b) => b.service); return xs.length ? (xs.length > 4 ? `${xs.slice(0, 3).join(', ')} and ${xs.length - 3} more apps` : list(xs)) : null; };
  const otel = names('otel'), gone = blind.filter((b) => b.why === 'no-sbom'), old = names('old-sdk'), wait = names('not-yet'), part = names('imports');
  return [otel && `We can't see which packages ${otel} ${blind.filter((b) => b.why === 'otel').length > 1 ? 'use, because they report' : 'uses, because it reports'} over OpenTelemetry. One step where you build ${blind.filter((b) => b.why === 'otel').length > 1 ? 'them' : 'it'} changes that.`,
    gone.length && `${list(gone.slice(0, 3).map((b) => `${b.service} ${b.version}`))}${gone.length > 3 ? ` and ${gone.length - 3} more` : ''} ${gone.length > 1 ? 'are' : 'is'} live, and nobody sent us what is in ${gone.length > 1 ? 'them' : 'it'}.`, old && `To check ${old}, update @obzerver/node there.`,
    wait && `No package list from ${wait} yet.`, part && `We see only some of the packages in ${part}, because it runs an older Node.js.`].filter(Boolean).join(' ');
}

export function simpleSecurity(db: Db, cfg: VulnConfig, w: { from: number; to: number; service?: string | null; env?: string | null }, base = '', key: Db = db): SimpleSecurity {
  const all = attacks(db, { from: w.from, to: w.to, service: w.service, env: w.env, status: 'open' });
  const real = all.filter((a) => a.severity !== 'info'), quiet = all.length - real.length;
  const gotIn = real.some((a) => a.detail.gotIn), hit = gotIn || real.some((a) => a.detail.reached || a.detail.served?.length);
  const leaks = leakItems(secretGroups(db, { from: w.from, to: w.to, service: w.service, status: 'open' }), base);
  const v = vulnerabilitiesView(db, cfg, { service: w.service, env: w.env, status: 'open' }, key, base);
  // Moderate and low ones wait in Advanced: here a "yes" has to mean something to do.
  const packages = v.packages.filter((p) => p.severity === 'critical' || p.severity === 'high');
  const checked = v.check.on && v.check.ok != null;
  const blind = v.blind.filter((b) => !w.service || b.service === w.service), missing = unseen(blind);
  // Nothing in view reports its packages (a Python app on its own): turning the check on wouldn't change the answer.
  const none = w.service ? blind.some((b) => b.why !== 'imports') : !v.apps && blind.length > 0;
  // Sign-ins that don't say where they come from: guessing can't be seen in those apps.
  const dark = unseenSignIns(db, w), darkNote = dark.length ? `We can't see password guessing on ${dark.length > 4 ? `${dark.slice(0, 3).join(', ')} and ${dark.length - 3} more apps` : list(dark)}: sign-ins there don't say which address they come from. It is a small change in the app.` : '';
  const sure = checked && !blind.length && !dark.length;

  const answers: SafetyAnswer[] = [
    { id: 'attacks', question: 'Is someone attacking me?', tone: hit ? 'bad' : real.length ? 'warn' : dark.length ? 'neutral' : 'good',
      answer: gotIn ? 'Yes, and someone got in' : hit ? 'Yes, and something got through' : real.some((a) => a.unsure) ? 'Yes, and we can\'t tell if anyone got in' : real.length ? 'Yes, but it looks like nobody got in' : dark.length ? 'Not that we can see' : 'No',
      ...(darkNote ? { note: darkNote, fixPrompt: addressPrompt(dark) } : quiet && !real.length ? { note: 'Only bots looking around, which happens to every app on the internet.' } : {}), items: real.map(attackItem) },
    { id: 'leaks', question: 'Am I leaking passwords or keys?', tone: leaks.length ? 'bad' : 'good', answer: leaks.length ? 'Yes' : 'No', items: leaks },
    { id: 'packages', question: 'Am I using anything unsafe?', tone: packages.length ? (packages.some((p) => p.malicious) ? 'bad' : 'warn') : sure ? 'good' : 'neutral',
      answer: packages.length ? `Yes, ${count(packages.length, 'package needs', 'packages need')} ${packages.some((p) => p.malicious) ? 'attention' : 'an update'}` : none ? 'We can\'t tell' : sure ? 'No' : checked ? 'Not in the apps we can check' : v.check.on ? 'Not checked yet' : 'Not checked',
      ...(v.check.on && v.check.error ? { note: `The last check didn't go through. ${v.check.error}. We keep trying.` }
        : v.check.on && !checked && !none ? { note: 'The first check runs a minute after your app reports what it uses.' }
          : v.check.mode === 'off' ? { note: 'This check is turned off on this server.' } : missing ? { note: missing, ...(v.upload && !packages.length ? { fixPrompt: v.upload.prompt } : {}) } : {}),
      items: packageItems(packages) },
  ];
  const n = answers.reduce((s, a) => s + a.items.length, 0);
  const top = answers.find((a) => a.items.length);
  return {
    tone: n ? 'bad' : sure ? 'good' : 'neutral',
    headline: n ? `${count(n, 'thing')} to fix` : sure ? 'Looks safe' : 'Nothing wrong so far',
    summary: gotIn ? 'Start with the account someone got into.' : n ? (n === 1 ? `${top!.items[0].title}.` : 'Start from the top.') : sure ? 'No attacks, no leaked secrets, no unsafe packages.' : blind.length || dark.length ? 'But there are things we can\'t check. They are listed below.' : 'One of the three checks hasn\'t run.',
    answers, turnOn: !v.check.on && v.check.mode === 'ask' && !none ? { packages: v.loaded } : null,
  };
}
