// Ask Obzeri in the demo: a small scripted "model" that speaks the Anthropic Messages API. It picks real
// tools for the question, lets the in-browser server run them, and writes the answer from what they returned,
// so every number and link is real demo data. A real install uses Claude or any OpenAI-compatible model.

export const DEMO_MODEL_URL = 'https://model.obzerver-demo.invalid';

type Json = Record<string, any>;
type Call = [tool: string, input: Json];
interface Plan { calls: Call[]; answer: (r: Json[]) => Json }

const DAY = { minutes: 1440 };
const ms = (n: number | null | undefined) => (n == null ? '—' : n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`);
const pct = (n: number | null | undefined) => (n == null ? '—' : `${(+n).toFixed(n < 1 ? 2 : 1)}%`);
const num = (n: number | null | undefined) => (n == null ? '—' : Math.round(n).toLocaleString('en-US'));
const NOTE = '\n\n(Demo: a scripted model wrote this from the tool results. A real install answers with Claude or any OpenAI-compatible model.)';

const has = (q: string, ...words: string[]) => words.some((w) => q.includes(w));

/**
 * A tool result as the server sends it. Since 0.26.2 it comes wrapped in <obzerver-data> (after a warning line when
 * the data looked like instructions): read what is inside.
 */
export function toolData(text: string): Json {
  const m = /<obzerver-data>\n?([\s\S]*?)\n?<\/obzerver-data>/.exec(text);
  try { return JSON.parse(m ? m[1] : text); } catch { return {}; }
}

function plan(question: string): Plan {
  const q = question.toLowerCase();
  if (has(q, 'forecast', 'predict', 'run out', 'running out', 'will break', 'about to', 'capacity', 'leak', 'out of memory', 'memory', 'weekend', 'getting worse', 'backlog', 'behind', 'llm budget', 'budget', 'תחזי', 'ייגמר', 'יגמר', 'זיכרון', 'דליפ')) return forecasts();
  if (has(q, 'graphql', 'resolver', 'mutation', 'גרף')) return graphql();
  if (has(q, 'release', 'deploy', 'version', 'stable', 'גרס', 'דיפלוי')) return releases();
  if (has(q, 'fix first', 'should i fix', 'broke', 'healthy', 'health', 'noticed', 'problem', 'urgent', 'תקין', 'בעי')) return health();
  if (has(q, 'database', 'query', 'queries', 'sql', 'n+1', 'מסד')) return database();
  if (has(q, 'redis', 'error', 'exception', 'checkout', 'fail', 'crash', 'שגיא', 'נפל')) return errors();
  if (has(q, 'slow', 'latency', 'time', 'faster', 'fast', 'p95', 'p99', 'performance', 'speed', 'page', 'endpoint', 'route', 'איט', 'זמן', 'מהיר')) return slow();
  if (has(q, 'changed', 'yesterday', 'compare', 'השתנה', 'אתמול')) return changed();
  if (has(q, 'usage', 'events', 'plan', 'cost', 'quota', 'שימוש', 'עלות')) return usage();
  return health();
}

function health(): Plan {
  return {
    calls: [['get_health', DAY]],
    answer: ([h]) => {
      const broke = (h.broke || []).slice(0, 4) as Json[];
      const errorLinks = broke.filter((b) => b.kind === 'error').map((b) => ({ kind: 'error', ref: String(b.id).replace(/^error:/, ''), label: b.title }));
      return {
        summary: `**${h.headline}.** ${h.summary}\n\n${broke.map((b) => `- **${b.title}**: ${b.detail}`).join('\n')}${NOTE}`,
        evidence: (h.vitals || []).slice(0, 4).map((v: Json) => ({ claim: v.label, value: `${v.value}${v.usual ? ` (${v.usual})` : ''}`, tool: 'get_health' })),
        links: errorLinks.slice(0, 3),
        confidence: 'high', confidenceReason: 'Read directly from the last 24 hours of telemetry and compared with the usual for the same hours.',
        followUps: ['What should I fix first?', 'Why is checkout failing?', 'Is my latest deploy OK?'],
      };
    },
  };
}

function forecasts(): Plan {
  return {
    calls: [['list_forecasts', {}]],
    answer: ([r]) => {
      const list = (r.forming || []) as Json[];
      const notYet = (r.notYet || []) as string[];
      if (!list.length) {
        return {
          summary: `**Nothing is heading for a limit right now.** Memory, connection pools, job queues, .NET thread pools, growing errors, SLO and LLM budgets, disk and CPU are watched every 5 minutes.${notYet.length ? `\n\nNot enough data yet for:\n${notYet.slice(0, 3).map((n) => `- ${n}`).join('\n')}` : ''}${NOTE}`,
          evidence: [], links: [], confidence: 'medium', confidenceReason: 'Forecasts need steady trends; none is steady enough to project.',
          followUps: ['Is my app healthy right now?', 'What should I fix first?'],
        };
      }
      const top = list[0];
      return {
        summary: `**${top.what}** (${top.confidence}).\n\n${top.why}${top.startedWith ? ` ${top.startedWith}` : ''}\n\n**What to do:** ${top.whatToDo}`
          + (list.length > 1 ? `\n\nAlso forming:\n${list.slice(1, 4).map((f) => `- ${f.what} (${f.confidence})`).join('\n')}` : '') + NOTE,
        evidence: list.slice(0, 4).map((f) => ({ claim: f.what, value: `now ${f.now}, limit ${f.limit}`, tool: 'list_forecasts' })),
        links: [],
        confidence: top.confidence === 'likely' ? 'high' : 'medium',
        confidenceReason: 'A straight-line trend fitted to the recent data and projected to the limit; the further ahead, the less certain.',
        followUps: ['Is my app healthy right now?', 'What changed since yesterday?'],
      };
    },
  };
}

function slow(): Plan {
  return {
    calls: [['list_operations', { ...DAY, sort: 'totalTime', limit: 5 }], ['list_queries', { ...DAY, limit: 5 }]],
    answer: ([ops, queries]) => {
      const top = (ops as Json[])[0];
      const q = (queries as Json[])[0];
      const n1 = (queries as Json[]).find((x) => x.nPlusOne);
      return {
        summary: `**${top.name}** (${top.service}) spends the most time: ${num(top.calls)} calls, p95 ${ms(top.p95)}, ${num(top.totalTime / 1000)} s in total over 24 hours.\n\n`
          + `- In the database, \`${q.name}\` takes the most time: ${num(q.calls)} calls, ${ms(q.total)} in total.\n`
          + (n1 ? `- \`${n1.name}\` looks like an **N+1**: about ${n1.perRequest} calls per request (up to ${n1.maxPerRequest}). Batching it is the cheapest win.\n` : '')
          + `\nStart from the slowest executions of ${top.name}.${NOTE}`,
        evidence: [
          { claim: 'Most total time', value: `${top.name} · ${num(top.totalTime / 1000)} s`, tool: 'list_operations' },
          { claim: `${top.name} p95`, value: ms(top.p95), tool: 'list_operations' },
          { claim: 'Heaviest query', value: `${q.name} · ${ms(q.total)}`, tool: 'list_queries' },
          ...(n1 ? [{ claim: 'N+1 pattern', value: `${n1.name} · ${n1.perRequest}/request`, tool: 'list_queries' }] : []),
        ],
        links: [{ kind: 'operation', ref: top.name, service: top.service, opKind: 'http', label: `${top.name} (${top.service})` }],
        confidence: 'high', confidenceReason: `Measured over ${num((ops as Json[]).reduce((n, o) => n + o.calls, 0))} requests in the last 24 hours.`,
        followUps: [`Why is ${top.name} slow?`, 'Did it get worse after the last release?'],
      };
    },
  };
}

function graphql(): Plan {
  return {
    calls: [['list_operations', { ...DAY, protocol: 'graphql', sort: 'totalTime', limit: 8 }]],
    answer: ([ops]) => {
      const list = ops as Json[];
      if (!list.length) return { summary: `No GraphQL operations in the last 24 hours.${NOTE}`, evidence: [], links: [], confidence: 'high', confidenceReason: 'Nothing was recorded.' };
      const top = list[0];
      const failing = list.filter((o) => o.failureRate > 0).sort((a, b) => b.failureRate - a.failureRate)[0];
      return {
        summary: `**${top.name}** spends the most time of your GraphQL operations: ${num(top.calls)} calls, p95 ${ms(top.p95)}, ${num(top.totalTime / 1000)} s in total.\n\n`
          + list.slice(1, 5).map((o) => `- ${o.name}: ${num(o.calls)} calls, p95 ${ms(o.p95)}${o.failureRate ? `, ${pct(o.failureRate)} failed` : ''}`).join('\n')
          + (failing ? `\n\n**${failing.name}** fails ${pct(failing.failureRate)} of the time: a resolver throws while HTTP still says 200. Open it to see which resolver and the error.` : '')
          + `\n\nIn ${top.name}, look at the resolver waterfall: a field resolver repeated once per item (×N) is the GraphQL N+1.${NOTE}`,
        evidence: list.slice(0, 4).map((o) => ({ claim: o.name, value: `${num(o.calls)} calls · p95 ${ms(o.p95)}`, tool: 'list_operations' })),
        links: [top, failing].filter((o): o is Json => !!o).map((o) => ({ kind: 'operation', ref: o.name, service: o.service, opKind: 'http', label: `${o.name} (${o.service})` })),
        confidence: 'high', confidenceReason: 'Each GraphQL request is timed and named after its operation.',
        followUps: [failing ? `Why does ${failing.name} fail?` : 'Is my latest deploy OK?', 'Which endpoint spends the most time in the database?'],
      };
    },
  };
}

function database(): Plan {
  return {
    calls: [['list_queries', { ...DAY, limit: 6 }], ['list_operations', { ...DAY, sort: 'totalTime', limit: 3 }]],
    answer: ([queries, ops]) => {
      const list = queries as Json[];
      const n1 = list.filter((x) => x.nPlusOne);
      return {
        summary: `The database time is led by \`${list[0].name}\` (${list[0].service}): ${num(list[0].calls)} calls, ${ms(list[0].total)} in total, avg ${ms(list[0].avg)}.\n\n`
          + list.slice(1, 4).map((x) => `- \`${x.name}\`: ${num(x.calls)} calls, p95 ${ms(x.p95)}${x.nPlusOne ? ', **N+1**' : ''}`).join('\n')
          + (n1.length ? `\n\n${n1.length} statement${n1.length === 1 ? ' runs' : 's run'} once per item inside a request (N+1). Load them in one query.` : '')
          + NOTE,
        evidence: list.slice(0, 4).map((x) => ({ claim: x.name, value: `${num(x.calls)} calls · ${ms(x.total)} total`, tool: 'list_queries' })),
        links: (ops as Json[]).slice(0, 2).map((o) => ({ kind: 'operation', ref: o.name, service: o.service, opKind: 'http', label: `${o.name} (${o.service})` })),
        confidence: 'high', confidenceReason: 'Statements are measured from every traced request in the last 24 hours.',
        followUps: ['Which endpoint spends the most time?', 'Why is the API slower this week?'],
      };
    },
  };
}

function errors(): Plan {
  return {
    calls: [['list_error_groups', { ...DAY, limit: 5 }], ['list_failed_executions', { ...DAY, limit: 5 }]],
    answer: ([groups, failed]) => {
      const g = (groups as Json[])[0];
      const f = (failed as Json[])[0];
      return {
        summary: `The top error is **${g.class}: ${g.message}** in ${g.operation} (${g.service}): ${num(g.count)} times for ${num(g.users)} users, first seen in **${g.firstVersion}**.\n\n`
          + (groups as Json[]).slice(1, 4).map((x) => `- ${x.class} in ${x.operation}: ${num(x.count)} times`).join('\n')
          + `\n\nIt started with release ${g.firstVersion}, so look at what that release changed in ${g.operation}.${NOTE}`,
        evidence: [
          { claim: 'Top error', value: `${g.class} · ${num(g.count)} times`, tool: 'list_error_groups' },
          { claim: 'First release with it', value: g.firstVersion, tool: 'list_error_groups' },
          ...(f ? [{ claim: 'Latest failure', value: `${f.name} · ${f.status}`, tool: 'list_failed_executions' }] : []),
        ],
        links: [
          { kind: 'error', ref: g.fingerprint, label: `${g.class}: ${g.message}`.slice(0, 80) },
          ...(f ? [{ kind: 'execution', ref: String(f.id), label: `Latest failed ${f.name}` }] : []),
        ],
        confidence: 'high', confidenceReason: 'Error groups and failures come straight from the last 24 hours.',
        followUps: ['Is my latest deploy OK?', `Show me a failed ${g.operation}`],
      };
    },
  };
}

function releases(): Plan {
  return {
    calls: [['list_releases', {}]],
    answer: ([list]) => {
      const rel = list as Json[];
      const bad = rel.find((r) => r.verdict === 'regression');
      const stable = [...rel].filter((r) => r.stats?.requests > 100).sort((a, b) => a.stats.errorRate - b.stats.errorRate)[0];
      return {
        summary: (bad ? `**${bad.service} ${bad.version} is a regression.** ${bad.summary}\n\n` : 'No release is flagged as a regression.\n\n')
          + `The most stable release is **${stable.service} ${stable.version}**: ${pct(stable.stats.errorRate)} server errors over ${num(stable.stats.requests)} requests.\n\n`
          + rel.slice(0, 4).map((r) => `- ${r.service} ${r.version}: ${r.verdict}, ${pct(r.stats.errorRate)} 5xx, p95 ${ms(r.stats.p95)}`).join('\n') + NOTE,
        evidence: rel.slice(0, 4).map((r) => ({ claim: `${r.service} ${r.version}`, value: `${r.verdict} · ${pct(r.stats.errorRate)} 5xx`, tool: 'list_releases' })),
        links: [bad, stable].filter((r): r is Json => !!r).map((r) => ({ kind: 'release', ref: r.version, service: r.service, label: `${r.service} ${r.version}` })),
        confidence: 'high', confidenceReason: 'Each verdict compares a release with the one before it on the same routes.',
        followUps: ['What broke in the latest release?', 'Why is checkout failing?'],
      };
    },
  };
}

function changed(): Plan {
  return {
    calls: [['get_overview', DAY], ['list_releases', {}]],
    answer: ([o, rel]) => {
      const k = o.kpis;
      const latest = (rel as Json[])[0];
      return {
        summary: `Over the last 24 hours: ${num(k.requests)} requests (usually ${num(k.usual?.requests)}), ${pct(k.failureRate)} server errors (usually ${pct(k.usual?.failureRate)}), p95 ${ms(k.p95)} (usually ${ms(k.usual?.p95)}).\n\n`
          + (latest ? `The biggest change is **${latest.service} ${latest.version}**: ${latest.summary}` : '')
          + (o.firing?.length ? `\n\n${o.firing.length} alert${o.firing.length === 1 ? ' is' : 's are'} firing: ${o.firing.map((f: Json) => f.name).join('; ')}.` : '') + NOTE,
        evidence: [
          { claim: 'Server errors', value: `${pct(k.failureRate)} (usually ${pct(k.usual?.failureRate)})`, tool: 'get_overview' },
          { claim: 'p95 latency', value: `${ms(k.p95)} (usually ${ms(k.usual?.p95)})`, tool: 'get_overview' },
          { claim: 'Requests', value: `${num(k.requests)} (usually ${num(k.usual?.requests)})`, tool: 'get_overview' },
          ...(latest ? [{ claim: 'Latest release', value: `${latest.service} ${latest.version}: ${latest.verdict}`, tool: 'list_releases' }] : []),
        ],
        links: latest ? [{ kind: 'release', ref: latest.version, service: latest.service, label: `${latest.service} ${latest.version}` }] : [],
        confidence: 'medium', confidenceReason: 'Compared with the same hours over the last 4 weeks; the release verdict needs a few hours of traffic to settle.',
        followUps: ['Why is checkout failing?', 'What should I fix first?'],
      };
    },
  };
}

function usage(): Plan {
  return {
    calls: [['get_usage', {}]],
    answer: ([u]) => ({
      summary: `This month your apps reported **${num(u.used)} events** on the **${u.plan?.name}** plan${u.included ? ` (${pct(u.pct)} of ${num(u.included)})` : ', which has no allowance'}. By type: ${num(u.kinds?.requests)} requests, ${num(u.kinds?.spans)} method spans, ${num(u.kinds?.logs)} log entries, ${num(u.kinds?.errors)} errors and ${num(u.kinds?.jobs)} job runs.${NOTE}`,
      evidence: [
        { claim: 'Events this month', value: num(u.used), tool: 'get_usage' },
        { claim: 'Projected by month end', value: num(u.projected), tool: 'get_usage' },
      ],
      links: [],
      confidence: 'high', confidenceReason: 'Counted as events arrive.',
      followUps: ['Which app sends the most events?', 'Is my app healthy right now?'],
    }),
  };
}

/** Handle one Anthropic Messages API call. */
export function respond(body: Json): Json {
  const messages = body.messages as Json[];
  const tools = (body.tools as Json[]).map((t) => t.name);
  // The question is the last user message with text that isn't a tool result.
  let qi = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const c = messages[i].content;
    if (messages[i].role === 'user' && (typeof c === 'string' || (c as Json[]).some((p) => p.type === 'text')) && !(Array.isArray(c) && c.some((p: Json) => p.type === 'tool_result'))) { qi = i; break; }
  }
  const content = messages[qi]?.content;
  const question = typeof content === 'string' ? content : (content as Json[] | undefined)?.filter((p) => p.type === 'text').map((p) => p.text).join(' ') ?? '';
  const results: Json[] = [];
  for (const m of messages.slice(qi + 1)) {
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const p of m.content as Json[]) {
      if (p.type !== 'tool_result') continue;
      const text = typeof p.content === 'string' ? p.content : (p.content as Json[]).map((x) => x.text).join('');
      results.push(toolData(text));
    }
  }
  // A demo never dead-ends: when a planned answer can't be written from what came back, it checks the app's health
  // (a fresh tool call) and answers from that instead.
  const fellBack = messages.slice(qi + 1).findIndex((m) => m.role === 'assistant' && Array.isArray(m.content) && (m.content as Json[]).some((c) => c.type === 'tool_use' && String(c.id).startsWith('demo_fallback')));
  const p = fellBack >= 0 ? health() : plan(question);
  if (fellBack >= 0) results.splice(0, results.length - 1);
  const usage = { input_tokens: Math.round(JSON.stringify(body).length / 4), output_tokens: 180 + results.length * 60 };
  const step = results.length;
  if (step < p.calls.length && tools.includes(p.calls[step][0])) {
    const [name, input] = p.calls[step];
    return { stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: `demo_${step}_${Date.now()}`, name, input }] };
  }
  let input: Json;
  try { input = p.answer(results); } catch {
    if (fellBack < 0 && tools.includes('get_health')) return { stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: `demo_fallback_${Date.now()}`, name: 'get_health', input: DAY }] };
    input = { summary: `Your app is running and reporting; open **Overview** for the last 24 hours.${NOTE}`, evidence: [], links: [], confidence: 'medium', confidenceReason: 'A summary of the demo data.', followUps: ['Is my app healthy right now?', 'What should I fix first?'] };
  }
  return { stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: `demo_answer_${Date.now()}`, name: 'answer', input }] };
}
