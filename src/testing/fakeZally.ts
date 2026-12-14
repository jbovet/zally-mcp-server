import { once } from 'events'
import { createServer, IncomingHttpHeaders, Server } from 'http'
import { AddressInfo } from 'net'

export interface FakeZally {
    url: string
    /** Path and headers of every request received, in order. */
    requests: { path: string; headers: IncomingHttpHeaders }[]
    close(): Promise<void>
}

/** The rules the fake Zally knows, as `/supported-rules` returns them. */
const RULES = [
    {
        code: '129',
        title: 'Kebab-case',
        type: 'MUST',
        url: 'https://z/129',
        is_active: true,
    },
    {
        code: '134',
        title: 'Plurals',
        type: 'SHOULD',
        url: 'https://z/134',
        is_active: true,
    },
    // Zally turns some rules off by default (`zally.ignoreRules`)
    {
        code: 'M008',
        title: 'Host should not be empty',
        type: 'MUST',
        url: 'https://z/M008',
        is_active: false,
    },
]

/**
 * Minimal Zally on 127.0.0.1, for end-to-end tests: two active rules (129,
 * 134), one inactive rule (M008) and one violation for any specification.
 * Like Zally, `/supported-rules` filters on `is_active` and ignores any
 * other query parameter.
 */
export async function startFakeZally(): Promise<FakeZally> {
    const requests: FakeZally['requests'] = []
    const server: Server = createServer((req, res) => {
        requests.push({ path: req.url ?? '', headers: req.headers })
        res.setHeader('content-type', 'application/json')
        const url = new URL(req.url ?? '/', 'http://zally')
        if (url.pathname === '/supported-rules') {
            const isActive = url.searchParams.get('is_active')
            res.end(
                JSON.stringify({
                    rules:
                        isActive === null
                            ? RULES
                            : RULES.filter(
                                  (rule) => String(rule.is_active) === isActive
                              ),
                })
            )
            return
        }
        if (url.pathname === '/api-violations') {
            res.end(
                JSON.stringify({
                    violations: [
                        {
                            title: 'Kebab-case',
                            description: 'd',
                            violation_type: 'MUST',
                            rule_link: 'https://z/129',
                            paths: ['/a'],
                        },
                    ],
                })
            )
            return
        }
        res.statusCode = 404
        res.end('{}')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo

    return {
        url: `http://127.0.0.1:${port}`,
        requests,
        close: async () => {
            server.closeAllConnections()
            await new Promise((resolve) => server.close(resolve))
        },
    }
}
