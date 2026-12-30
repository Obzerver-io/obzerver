// 0.33.0: security headers on every response, and a content security policy for the two kinds of page there are.
import type { FastifyInstance } from 'fastify';

/**
 * The dashboard: only its own scripts, styles, images and API. Telemetry it shows (log lines, paths, error messages)
 * comes from outside, so if a way to inject markup were ever found, no script would run and nothing could be sent out.
 * Inline styles are allowed: the toasts and charts add their own.
 */
export const DASHBOARD_CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:",
  "connect-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

/** A public status page: no scripts at all. It may be shown inside your own site, so framing stays allowed. */
export const STATUS_CSP = ["default-src 'none'", "style-src 'unsafe-inline'", "img-src 'self' data:", "base-uri 'none'", "form-action 'none'"].join('; ');

export function securityHeaders(app: FastifyInstance, o: { https: boolean }): void {
  app.addHook('onRequest', async (req, reply) => {
    const statusPage = req.url.startsWith('/status/');
    reply.header('x-content-type-options', 'nosniff');
    // Dashboard addresses hold trace ids and invite tokens: never pass them to another site.
    reply.header('referrer-policy', 'same-origin');
    reply.header('permissions-policy', 'camera=(), geolocation=(), microphone=(), payment=(), usb=()');
    reply.header('content-security-policy', statusPage ? STATUS_CSP : DASHBOARD_CSP);
    if (!statusPage) reply.header('x-frame-options', 'DENY');
    // Only when OBZERVER_PUBLIC_URL says the dashboard is served over HTTPS.
    if (o.https) reply.header('strict-transport-security', 'max-age=15552000');
  });
}
