import { afterEach, describe, expect, it } from 'vitest';
import { trace } from '@opentelemetry/api';
import { initOtel, shutdownOtel } from '../otel';

// initOtel loads the SDK lazily (dynamic imports); these check it still
// starts a real tracer provider when telemetry is on, and stays off otherwise.
describe('initOtel', () => {
  const saved = { ...process.env };
  afterEach(async () => {
    await shutdownOtel();
    trace.disable();
    process.env = { ...saved };
  });

  it('leaves tracing off when no endpoint is set', async () => {
    delete process.env.OTEL_ENABLED;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    await initOtel('otel-spec');
    expect(trace.getTracer('otel-spec').startSpan('noop').isRecording()).toBe(false);
  });

  it('starts the SDK when an endpoint is set', async () => {
    // Nothing listens here; no span is ended, so nothing is exported.
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:9/v1/traces';
    await initOtel('otel-spec');
    const span = trace.getTracer('otel-spec').startSpan('recorded');
    expect(span.isRecording()).toBe(true);
  }, 30_000);
});
