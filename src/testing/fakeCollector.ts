import { once } from 'events'
import { createServer, Server } from 'http'
import { AddressInfo } from 'net'

type OtlpValue = {
    stringValue?: string
    intValue?: string | number
    boolValue?: boolean
}
type OtlpAttribute = { key: string; value: OtlpValue }

/** One span as received over OTLP/HTTP JSON, with flattened attributes. */
export interface CollectedSpan {
    traceId: string
    spanId: string
    parentSpanId?: string
    name: string
    kind: number
    status?: { code?: number; message?: string }
    attributes: Record<string, string | number | boolean | undefined>
    resource: Record<string, string | number | boolean | undefined>
}

export interface FakeCollector {
    /** Base URL, for OTEL_EXPORTER_OTLP_ENDPOINT. */
    url: string
    spans: CollectedSpan[]
    /** Names of the metrics received. */
    metrics: Set<string>
    close(): Promise<void>
}

const flatten = (attributes: OtlpAttribute[] = []) =>
    Object.fromEntries(
        attributes.map(({ key, value }) => [
            key,
            value.stringValue ??
                (value.intValue !== undefined
                    ? Number(value.intValue)
                    : value.boolValue),
        ])
    )

/**
 * OTLP/HTTP collector for end-to-end tests. Exporters must use
 * OTEL_EXPORTER_OTLP_PROTOCOL=http/json.
 */
export async function startFakeCollector(): Promise<FakeCollector> {
    const spans: CollectedSpan[] = []
    const metrics = new Set<string>()
    const server: Server = createServer((req, res) => {
        let body = ''
        req.on('data', (chunk) => (body += chunk))
        req.on('end', () => {
            const payload = body ? JSON.parse(body) : {}
            if (req.url === '/v1/traces') {
                for (const resourceSpans of payload.resourceSpans ?? []) {
                    const resource = flatten(resourceSpans.resource?.attributes)
                    for (const scopeSpans of resourceSpans.scopeSpans ?? []) {
                        for (const span of scopeSpans.spans ?? []) {
                            spans.push({
                                ...span,
                                parentSpanId: span.parentSpanId || undefined,
                                attributes: flatten(span.attributes),
                                resource,
                            })
                        }
                    }
                }
            }
            if (req.url === '/v1/metrics') {
                for (const resourceMetrics of payload.resourceMetrics ?? []) {
                    for (const scopeMetrics of resourceMetrics.scopeMetrics ??
                        []) {
                        for (const metric of scopeMetrics.metrics ?? []) {
                            metrics.add(metric.name)
                        }
                    }
                }
            }
            res.setHeader('content-type', 'application/json')
            res.end('{}')
        })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo

    return {
        url: `http://127.0.0.1:${port}`,
        spans,
        metrics,
        close: async () => {
            server.closeAllConnections()
            await new Promise((resolve) => server.close(resolve))
        },
    }
}
