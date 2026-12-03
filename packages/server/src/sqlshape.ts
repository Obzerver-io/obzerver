// SQL statements that arrive over OpenTelemetry are stored as the app sent them. EF Core, Dapper and most ORMs send
// parameters (@p0, $1, ?), but hand-written SQL can carry literal values, and then every value would be its own
// "query". Here a statement gets the shape the Node SDK gives it before it leaves the process: literals as ?, long
// IN lists as one ?, whitespace collapsed. T-SQL is covered too: N'…' strings, @p0 parameters, [bracketed] names.

/** The statement with its values taken out. Double quotes hold a value only in MySQL; elsewhere they quote names. */
export function sqlShape(sql: string, system?: string | null): string {
  let s = String(sql)
    .replace(/\bN'(?:[^']|'')*'/g, '?')
    .replace(/'(?:[^'\\]|\\.|'')*'/g, '?');
  if (system === 'mysql' || system === 'mariadb') s = s.replace(/"(?:[^"\\]|\\.)*"(?=\s*(?:=|,|\)|$))/g, '?');
  return s
    .replace(/(?<![\w\]])@[A-Za-z_][\w]*/g, '?')
    .replace(/\$\d+/g, '?')
    .replace(/(?<![\w\].])-?\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/0x[0-9a-f]+/gi, '?')
    .replace(/\(\s*\?(?:\s*,\s*\?)+\s*\)/g, '(?)')
    .replace(/VALUES\s*\(\?\)(?:\s*,\s*\(\?\))+/gi, 'VALUES (?)')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
}

/** "SELECT orders", "INSERT order_items", "UPDATE users": the verb and the first table, schema and brackets left out. */
export function sqlName(sql: string): string {
  const s = String(sql).trim().replace(/^\(+/, '');
  const verb = (/^\s*(\w+)/.exec(s)?.[1] ?? 'QUERY').toUpperCase();
  const m = /\b(?:from|into|update|join|table|merge(?:\s+into)?)\s+((?:\[[^\]]+\]|`[^`]+`|"[^"]+"|[\w]+)(?:\s*\.\s*(?:\[[^\]]+\]|`[^`]+`|"[^"]+"|[\w]+))*)/i.exec(s);
  if (!m) return verb === 'EXEC' || verb === 'EXECUTE' ? `EXEC ${(/^\s*exec(?:ute)?\s+([\w.[\]]+)/i.exec(s)?.[1] ?? '').replace(/[[\]]/g, '')}`.trim() : verb;
  const parts = m[1].split('.').map((p) => p.trim().replace(/^[[`"]|[\]`"]$/g, ''));
  const table = parts[parts.length - 1];
  return `${verb} ${table}`;
}

/** SQL Server error numbers, as their messages say them, so failures group by what went wrong. */
const MSSQL_ERRORS: Record<number, string> = {
  1205: 'deadlock: the transaction was chosen as the deadlock victim',
  1222: 'lock request time out period exceeded',
  2627: 'violation of PRIMARY KEY or UNIQUE constraint (duplicate key)',
  2601: 'cannot insert duplicate key row (unique index)',
  547: 'conflicted with a FOREIGN KEY or CHECK constraint',
  515: 'cannot insert the value NULL into a column that does not allow nulls',
  [-2]: 'execution timeout expired',
  18456: 'login failed',
  4060: 'cannot open the database requested by the login',
  53: 'a network-related error occurred while connecting',
  [-1]: 'a network-related error occurred while connecting',
};
/** The message a SQL Server error number stands for, when the span carries the number but no message. The number itself
 *  stays out of the text: errors group by message with numbers taken out, and "error ?" would say nothing. */
export const mssqlErrorText = (code: unknown): string | null => {
  const n = typeof code === 'number' ? code : typeof code === 'string' && /^-?\d+$/.test(code) ? Number(code) : null;
  return n != null && MSSQL_ERRORS[n] ? `SQL Server: ${MSSQL_ERRORS[n]}` : null;
};
