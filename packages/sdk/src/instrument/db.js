'use strict';
const { startSpan } = require('../context');

const kPatched = Symbol.for('tracebeam.db.patched');

/** Strip literal values from a statement so nothing sensitive leaves the process. */
function normalizeSql(sql) {
  return String(sql)
    .replace(/'(?:[^'\\]|\\.|'')*'/g, '?')
    .replace(/"(?:[^"\\]|\\.)*"(?=\s*(?:=|,|\)|$))/g, '?')
    .replace(/\$\d+/g, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\(\s*\?(?:\s*,\s*\?)+\s*\)/g, '(?)')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
}

/** "SELECT orders", "INSERT order_items", "UPDATE users" */
function summarizeSql(sql) {
  const s = String(sql).trim();
  const verb = (s.match(/^\s*(\w+)/) || [, 'QUERY'])[1].toUpperCase();
  const table = (s.match(/\b(?:from|into|update|join|table)\s+[`"[]?([\w.]+)/i) || [])[1];
  return table ? `${verb} ${table.replace(/^public\./, '')}` : verb;
}

function dbSpan(system, statement, extra) {
  const norm = normalizeSql(statement);
  return startSpan(`${system === 'redis' ? 'redis ' : ''}${system === 'redis' ? statement : summarizeSql(norm)}`, 'db', {
    system,
    statement: system === 'redis' ? statement : norm,
    ...extra,
  });
}

function finishWith(span, out, errorFromCb) {
  if (!span) return out;
  if (out && typeof out.then === 'function' && !errorFromCb) {
    out.then((r) => { if (r && typeof r.rowCount === 'number') span.attrs.rows = r.rowCount; span.finish(); }, (e) => span.fail(e).finish());
  }
  return out;
}

function patchPg(pg) {
  const Client = pg && (pg.Client || (pg.default && pg.default.Client));
  if (!Client || Client.prototype.query[kPatched]) return false;
  const orig = Client.prototype.query;
  Client.prototype.query = function (config, values, cb) {
    const text = typeof config === 'string' ? config : config && config.text;
    if (!text) return orig.apply(this, arguments);
    const span = dbSpan('postgres', text, { db: this.database, host: this.host });
    if (!span) return orig.apply(this, arguments);
    const args = Array.from(arguments);
    const cbIdx = args.findIndex((a) => typeof a === 'function');
    if (cbIdx >= 0) {
      const ucb = args[cbIdx];
      args[cbIdx] = function (err, res) {
        if (err) span.fail(err); else if (res && typeof res.rowCount === 'number') span.attrs.rows = res.rowCount;
        span.finish();
        return ucb.apply(this, arguments);
      };
      return orig.apply(this, args);
    }
    let out;
    try { out = orig.apply(this, args); } catch (e) { span.fail(e).finish(); throw e; }
    if (out && typeof out.then === 'function') return finishWith(span, out);
    if (out && typeof out.on === 'function') { // Submittable (cursor, stream)
      out.once('end', () => span.finish());
      out.once('error', (e) => span.fail(e).finish());
    } else span.finish();
    return out;
  };
  Client.prototype.query[kPatched] = true;
  return true;
}

function patchMysql2(mysql) {
  const Conn = mysql && mysql.Connection;
  if (!Conn) return false;
  let patched = false;
  for (const method of ['query', 'execute']) {
    let proto = Conn.prototype;
    while (proto && !Object.prototype.hasOwnProperty.call(proto, method)) proto = Object.getPrototypeOf(proto);
    if (!proto || proto[method][kPatched]) continue;
    const orig = proto[method];
    proto[method] = function (sql, values, cb) {
      const text = typeof sql === 'string' ? sql : sql && sql.sql;
      if (!text) return orig.apply(this, arguments);
      const span = dbSpan('mysql', text, { db: this.config && this.config.database, host: this.config && this.config.host });
      if (!span) return orig.apply(this, arguments);
      const args = Array.from(arguments);
      const cbIdx = args.findIndex((a) => typeof a === 'function');
      if (cbIdx >= 0) {
        const ucb = args[cbIdx];
        args[cbIdx] = function (err, rows) {
          if (err) span.fail(err); else if (Array.isArray(rows)) span.attrs.rows = rows.length;
          span.finish();
          return ucb.apply(this, arguments);
        };
        return orig.apply(this, args);
      }
      const out = orig.apply(this, args);
      if (out && typeof out.once === 'function') {
        out.once('end', () => span.finish());
        out.once('error', (e) => span.fail(e).finish());
      } else span.finish();
      return out;
    };
    proto[method][kPatched] = true;
    patched = true;
  }
  return patched;
}

function patchIoredis(Redis) {
  const R = Redis && (Redis.default || Redis);
  if (!R || !R.prototype || !R.prototype.sendCommand || R.prototype.sendCommand[kPatched]) return false;
  const orig = R.prototype.sendCommand;
  R.prototype.sendCommand = function (command) {
    const span = command && command.name ? dbSpan('redis', String(command.name).toUpperCase(), { host: this.options && this.options.host }) : null;
    const out = orig.apply(this, arguments);
    if (span) {
      if (command.promise && typeof command.promise.then === 'function') command.promise.then(() => span.finish(), (e) => span.fail(e).finish());
      else span.finish();
    }
    return out;
  };
  R.prototype.sendCommand[kPatched] = true;
  return true;
}

module.exports = { patchPg, patchMysql2, patchIoredis, normalizeSql, summarizeSql };
