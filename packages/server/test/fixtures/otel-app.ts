// An Express app instrumented by the official OpenTelemetry Node SDK, nothing from Obzerver: it exports its
// traces to OBZ_URL/v1/traces over OTLP/HTTP, as protobuf or JSON (OTEL_PROTOCOL). Prints its port when ready;
// stops (flushing the exporter) on SIGTERM.
import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter as JsonExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPTraceExporter as ProtoExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { createRequire } from 'node:module';

const exporterOptions = { url: `${process.env.OBZ_URL}/v1/traces`, headers: { 'x-obzerver-key': process.env.OBZ_KEY ?? '' } };
const exporter = process.env.OTEL_PROTOCOL === 'json' ? new JsonExporter(exporterOptions) : new ProtoExporter(exporterOptions);
// Named the usual way, by environment: OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES (set by the test).
const sdk = new NodeSDK({
  // One span at a time, as it ends: a request's spans reach Obzerver before the request's own span.
  spanProcessors: [new SimpleSpanProcessor(exporter)],
  instrumentations: [new HttpInstrumentation(), new ExpressInstrumentation()],
});
sdk.start();

// Loaded after the SDK started, so the instrumentation wraps them.
const require = createRequire(import.meta.url);
const express = require('express');
const http = require('node:http');
const { trace } = require('@opentelemetry/api');
const tracer = trace.getTracer('orders-db');

// An upstream the app calls (its own server, so the call is a real outbound HTTP request).
const upstream = http.createServer((_req: unknown, res: { end(s: string): void }) => res.end('{"ok":true}'));
await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
const upstreamPort = upstream.address().port;

const app = express();
app.get('/users/:id', async (req: any, res: any) => {
  // A query, as a database instrumentation would report it.
  await tracer.startActiveSpan('SELECT users', { kind: 3, attributes: { 'db.system.name': 'postgresql', 'db.query.text': 'SELECT * FROM users WHERE id = $1' } }, async (span: any) => {
    await new Promise((r) => setTimeout(r, 5));
    span.end();
  });
  const body = await new Promise<string>((resolve) => http.get(`http://127.0.0.1:${upstreamPort}/profile/${req.params.id}`, (r: any) => {
    let s = '';
    r.on('data', (c: string) => { s += c; });
    r.on('end', () => resolve(s));
  }));
  res.json({ id: req.params.id, upstream: JSON.parse(body) });
});
app.get('/boom', () => { throw new TypeError('Cannot read properties of undefined (reading \'total\')'); });
app.use((err: Error, _req: unknown, res: any, _next: unknown) => {
  trace.getActiveSpan()?.recordException(err);
  res.status(500).json({ error: err.message });
});
const server = app.listen(0, '127.0.0.1', () => console.log(`PORT ${server.address().port}`));

process.on('SIGTERM', async () => {
  server.close();
  upstream.close();
  await sdk.shutdown();
  process.exit(0);
});
