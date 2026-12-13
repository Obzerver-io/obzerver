import nodemailer, { type Mail } from 'nodemailer';
import { getSetting } from './db.js';
import type { Db } from './db.js';

export interface MailConfig {
  /** smtp://user:pass@host:587 or smtps://user:pass@host:465 */
  url: string | null;
  from: string | null;
  /** Where the config came from: environment variables win over dashboard settings. */
  source: 'env' | 'settings' | null;
}

export interface MailMessage { to: string[]; subject: string; text: string; html: string }

/** SMTP settings are server-wide: pass the main database, not a project's. */
export function mailConfig(db: Db): MailConfig {
  const envUrl = process.env.OBZERVER_SMTP_URL;
  if (envUrl) return { url: envUrl, from: process.env.OBZERVER_MAIL_FROM || defaultFrom(envUrl), source: 'env' };
  const url = getSetting(db, 'smtp_url');
  if (url) return { url, from: getSetting(db, 'mail_from') || defaultFrom(url), source: 'settings' };
  return { url: null, from: null, source: null };
}

function defaultFrom(url: string): string {
  try {
    const u = new URL(url);
    const user = decodeURIComponent(u.username);
    return user.includes('@') ? `Obzerver <${user}>` : `Obzerver <obzerver@${u.hostname}>`;
  } catch {
    return 'Obzerver <obzerver@localhost>';
  }
}

/** The SMTP URL with the password hidden, for display. */
export function maskSmtpUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.password) u.password = '••••';
    return u.toString();
  } catch {
    return 'invalid URL';
  }
}

export function parseRecipients(to: string | string[] | undefined): string[] {
  const list = Array.isArray(to) ? to : String(to || '').split(/[,;\s]+/);
  return [...new Set(list.map((s) => s.trim()).filter((s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)))];
}

const transports = new Map<string, Mail>();

export async function sendMail(db: Db, msg: MailMessage): Promise<{ messageId: string }> {
  const cfg = mailConfig(db);
  if (!cfg.url) throw new Error('Email is not configured: set OBZERVER_SMTP_URL or configure SMTP in Settings');
  if (!msg.to.length) throw new Error('No valid recipients');
  let transport = transports.get(cfg.url);
  if (!transport) {
    // The URL and the timeouts in one options object: a second argument would be message defaults, not SMTP options
    // (before 0.29.2 the timeouts were passed that way, so they never applied).
    transport = nodemailer.createTransport({ url: cfg.url, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000 });
    transports.set(cfg.url, transport);
  }
  const info = await transport.sendMail({ from: cfg.from || undefined, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html });
  return { messageId: String(info.messageId) };
}

export function resetMailTransports(): void {
  for (const t of transports.values()) t.close();
  transports.clear();
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface AlertMailInput { ruleName: string; state: string; message: string; link: string | null; ts: number }

/** A plain, client-safe alert email (inline styles only). */
export function alertEmail({ ruleName, state, message, link, ts }: AlertMailInput): Omit<MailMessage, 'to'> {
  const firing = state === 'firing';
  const color = firing ? '#d03b3b' : state === 'resolved' ? '#0ca30c' : '#6b6b7b';
  const label = firing ? 'FIRING' : state === 'resolved' ? 'RESOLVED' : state.toUpperCase();
  const when = new Date(ts).toUTCString();
  const subject = `[${label}] ${ruleName}`;
  const text = `${ruleName} is ${label}\n\n${message}\n\n${when}${link ? `\n\nOpen in Obzerver: ${link}` : ''}\n`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f4f6;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#18181b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#fff;border-radius:10px;border:1px solid #e4e4e7">
<tr><td style="padding:18px 22px;border-bottom:1px solid #eee;font-weight:600;font-size:15px">Obzerver alert</td></tr>
<tr><td style="padding:22px">
<div style="display:inline-block;padding:3px 10px;border-radius:999px;background:${color};color:#fff;font-size:12px;font-weight:600;letter-spacing:.04em">${label}</div>
<h1 style="font-size:18px;margin:14px 0 8px">${esc(ruleName)}</h1>
<p style="font-size:14px;line-height:1.5;margin:0 0 14px;color:#3f3f46">${esc(message)}</p>
<p style="font-size:12px;color:#71717a;margin:0 0 18px">${esc(when)}</p>
${link ? `<a href="${esc(link)}" style="display:inline-block;background:#ff3d7f;color:#fff;text-decoration:none;padding:9px 16px;border-radius:7px;font-size:13px;font-weight:600">Open in Obzerver</a>` : ''}
</td></tr></table></body></html>`;
  return { subject, text, html };
}
