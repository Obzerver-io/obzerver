const parse = (s, fb) => { try { return JSON.parse(s); } catch { return fb; } };

export function issueRow(r) {
  return {
    id: r.id, title: r.title, status: r.status, severity: r.severity, owner: r.owner, due: r.due, description: r.description,
    sourceType: r.source_type, sourceRef: r.source_ref, service: r.service, created: r.created, updated: r.updated,
    resolvedAt: r.resolved_at, fixVersion: r.fix_version, timeline: parse(r.timeline, []),
  };
}

/**
 * "Did a release fix this?" for error- and route-scoped issues. Judged on the
 * release's own traffic for the affected scope.
 */
export function verifyFix(db, issueId, versionArg) {
  const r = db.prepare('SELECT * FROM issues WHERE id = ?').get(Number(issueId));
  if (!r) return { verdict: 'not_found' };
  const version = versionArg || r.fix_version;
  if (!r.source_type || !['error', 'execution', 'operation'].includes(r.source_type)) return { verdict: 'not_enough_data', reason: 'Issue has no measurable scope (link it to an error group or route).' };

  let fingerprint = null;
  let operation = null;
  let service = r.service;
  if (r.source_type === 'error') {
    fingerprint = r.source_ref;
    const g = db.prepare('SELECT operation, service FROM error_groups WHERE fingerprint = ?').get(fingerprint);
    operation = g && g.operation; service = service || (g && g.service);
  } else if (r.source_type === 'execution') {
    const t = db.prepare('SELECT name, service, fingerprint FROM traces WHERE id = ?').get(Number(r.source_ref));
    if (t) { operation = t.name; service = t.service; fingerprint = t.fingerprint; }
  } else operation = r.source_ref;

  let since = r.resolved_at || r.created;
  if (version) {
    const v = db.prepare('SELECT MIN(ts) first FROM traces WHERE version = ?' + (service ? ' AND service = ?' : '')).get(version, ...(service ? [service] : []));
    if (!v || !v.first) return { verdict: 'too_early', reason: `Release ${version} has not served traffic yet.`, version };
    since = v.first;
  }
  const verCond = version ? ' AND version = ?' : '';
  const verArgs = version ? [version] : [];
  const reqs = operation
    ? db.prepare(`SELECT COUNT(*) n, SUM(CASE WHEN status >= 500 OR failed = 1 THEN 1 ELSE 0 END) f FROM traces WHERE name = ? AND ts >= ?${verCond}`).get(operation, since, ...verArgs)
    : { n: 0, f: 0 };
  const occ = fingerprint ? db.prepare(`SELECT COUNT(*) n FROM errors WHERE fingerprint = ? AND ts >= ?${verCond}`).get(fingerprint, since, ...verArgs).n : 0;
  const newGroups = version ? db.prepare('SELECT COUNT(*) n FROM error_groups WHERE first_version = ? AND handled = 0' + (service ? ' AND service = ?' : '')).get(version, ...(service ? [service] : [])).n : 0;

  let verdict;
  let reason;
  if (occ > 0) { verdict = 'not_fixed'; reason = `${occ} occurrence(s) of the error since ${version ? `release ${version}` : 'the fix'}.`; }
  else if (operation && reqs.n < 30) { verdict = 'too_early'; reason = `Only ${reqs.n} request(s) to ${operation} since ${version ? `release ${version}` : 'the fix'}; need 30.`; }
  else if (!operation && !fingerprint) { verdict = 'not_enough_data'; reason = 'No measurable scope.'; }
  else { verdict = 'fixed'; reason = `${reqs.n} request(s) to ${operation || 'the scope'} with no recurrence${reqs.f ? ` (${reqs.f} unrelated failure(s))` : ''}.`; }
  return { verdict, reason, version: version || null, since, requests: reqs.n, failures: reqs.f || 0, occurrences: occ, newErrorGroupsInRelease: newGroups, operation, fingerprint };
}

/** Background pass: issues in "verifying" close or reopen automatically. */
export function runVerification(db) {
  const now = Date.now();
  for (const r of db.prepare("SELECT * FROM issues WHERE status = 'verifying'").all()) {
    const v = verifyFix(db, r.id);
    const tl = parse(r.timeline, []);
    if (v.verdict === 'fixed') {
      tl.push({ ts: now, text: `Verified fixed: ${v.reason}` });
      db.prepare("UPDATE issues SET status = 'closed', updated = ?, timeline = ? WHERE id = ?").run(now, JSON.stringify(tl), r.id);
    } else if (v.verdict === 'not_fixed') {
      tl.push({ ts: now, text: `Reopened: ${v.reason}` });
      db.prepare("UPDATE issues SET status = 'open', updated = ?, timeline = ? WHERE id = ?").run(now, JSON.stringify(tl), r.id);
    } else if (now - (r.resolved_at || r.updated) > 7 * 86400e3) {
      tl.push({ ts: now, text: 'No conclusion after 7 days: marked unverified.' });
      db.prepare("UPDATE issues SET status = 'unverified', updated = ?, timeline = ? WHERE id = ?").run(now, JSON.stringify(tl), r.id);
    }
  }
}
