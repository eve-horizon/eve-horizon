// Only the API is imported up front. The SDK, exporters and
// auto-instrumentations (about 2 MB of code, including the gRPC stack and the
// GCP resource detector) load inside initOtel, and only when telemetry is on:
// every service and the agent CLI import this module through @eve/shared, and
// evaluating that code took about 1 s of each runner pod's boot under gVisor.
// Instrumentation still starts at sdk.start(), as before.
import type { NodeSDK } from '@opentelemetry/sdk-node';
import { trace, type Span } from '@opentelemetry/api';

let sdk: NodeSDK | null = null;

export function stampRequestId(span: Span | undefined | null, reqId: string | undefined | null): void {
  if (!span || !reqId) {
    return;
  }
  span.setAttribute('request_id', reqId);
  span.setAttribute('eve.request_id', reqId);
}

export function stampCurrentRequestId(reqId: string | undefined | null): void {
  stampRequestId(trace.getActiveSpan(), reqId);
}

export async function initOtel(serviceName: string): Promise<void> {
  if (process.env.OTEL_DISABLED === 'true') {
    return;
  }

  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const enabled = process.env.OTEL_ENABLED === 'true' || Boolean(endpoint);
  if (!enabled) {
    return;
  }

  const [
    { NodeSDK },
    { getNodeAutoInstrumentations },
    { Resource },
    { SemanticResourceAttributes },
    { OTLPTraceExporter },
    { OTLPMetricExporter },
    { PeriodicExportingMetricReader },
  ] = await Promise.all([
    import('@opentelemetry/sdk-node'),
    import('@opentelemetry/auto-instrumentations-node'),
    import('@opentelemetry/resources'),
    import('@opentelemetry/semantic-conventions'),
    import('@opentelemetry/exporter-trace-otlp-http'),
    import('@opentelemetry/exporter-metrics-otlp-http'),
    import('@opentelemetry/sdk-metrics'),
  ]);

  const resource = new Resource({
    [SemanticResourceAttributes.SERVICE_NAME]: serviceName,
  });

  const traceExporter = new OTLPTraceExporter(
    endpoint ? { url: endpoint } : {},
  );

  const metricReader = new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter(endpoint ? { url: endpoint } : {}),
  }) as unknown as import('@opentelemetry/sdk-metrics').MetricReader;

  sdk = new NodeSDK({
    resource,
    traceExporter,
    metricReader,
    instrumentations: [getNodeAutoInstrumentations()],
  });

  await sdk.start();

  process.on('SIGTERM', shutdownOtel);
  process.on('SIGINT', shutdownOtel);
}

/** Flush and stop the SDK started by initOtel (a no-op when it is off). */
export async function shutdownOtel(): Promise<void> {
  try {
    await sdk?.shutdown();
  } catch (error) {
    console.error('OTEL shutdown failed', error);
  } finally {
    sdk = null;
  }
}
