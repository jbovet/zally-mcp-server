import { SERVER_INFO } from '../services/mcpService'

/** Where the server serves its OpenAPI document. */
export const OPENAPI_DOCUMENT_PATH = '/openapi.json'

/**
 * The MCP revision the server implements natively. The SDK exports no
 * constant for it: LATEST_PROTOCOL_VERSION is the newest legacy revision.
 */
export const MCP_PROTOCOL_VERSION = '2026-07-28'

const jsonRpcError = (code: number, message: string, id: unknown = null) => ({
    jsonrpc: '2.0',
    error: { code, message },
    id,
})

/** A JSON-RPC error response that is the only body of a status code. */
const jsonRpcErrorResponse = (
    description: string,
    examples: Record<string, { summary: string; value: unknown }>
) => ({
    description,
    content: {
        'application/json': {
            schema: { $ref: '#/components/schemas/JsonRpcErrorResponse' },
            examples,
        },
    },
})

/** The `_meta` envelope that 2026-07-28 clients put in every request. */
const requestEnvelope = {
    'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
    'io.modelcontextprotocol/clientInfo': {
        name: 'example-client',
        version: '1.0.0',
    },
    'io.modelcontextprotocol/clientCapabilities': {},
}

const rateLimitHeaders = {
    RateLimit: { $ref: '#/components/headers/RateLimit' },
    'RateLimit-Policy': { $ref: '#/components/headers/RateLimitPolicy' },
}

const methodNotAllowed = (operationId: string, summary: string) => ({
    operationId,
    tags: ['MCP'],
    summary,
    description:
        'The server is stateless: it keeps no sessions and opens no ' +
        'server-to-client stream, so it answers `405` as the MCP ' +
        'Streamable HTTP transport allows.',
    responses: {
        '405': jsonRpcErrorResponse('Not supported by a stateless server', {
            methodNotAllowed: {
                summary: 'Method not allowed',
                value: jsonRpcError(-32000, 'Method not allowed.'),
            },
        }),
    },
})

/**
 * Builds the OpenAPI description of the server's HTTP endpoints.
 *
 * The MCP surface (tools, resources, prompts) travels as JSON-RPC inside
 * `POST /mcp`; docs/mcp-reference.md describes it, generated from the
 * server's own definitions (`npm run docs`).
 *
 * The document is OpenAPI 3.0.3 rather than 3.1: Zally checks every document
 * against the 3.0 schema, so a 3.1 document would fail the very linter this
 * server fronts.
 */
export function createOpenApiDocument() {
    return {
        openapi: '3.0.3',
        info: {
            title: 'API Linter MCP Server',
            version: SERVER_INFO.version,
            description:
                'Model Context Protocol (MCP) server that lints OpenAPI and ' +
                'Swagger specifications with [Zally](https://github.com/zalando/zally).\n\n' +
                'MCP clients talk to it over the Streamable HTTP transport at ' +
                '`POST /mcp`. Its tools, resources and prompts are described ' +
                'in [docs/mcp-reference.md](https://github.com/jbovet/zally-mcp-server/blob/main/docs/mcp-reference.md). ' +
                'The other endpoints are for operations: health checks, ' +
                'Prometheus metrics and this document.',
            contact: {
                name: 'zally-mcp-server maintainers',
                url: 'https://github.com/jbovet/zally-mcp-server/issues',
            },
            license: {
                name: 'MIT',
                url: 'https://github.com/jbovet/zally-mcp-server/blob/main/LICENSE.md',
            },
            'x-api-id': 'c6f4e2f0-5b8f-4d3c-9a77-2f1e0d6b4a51',
            'x-audience': 'company-internal',
        },
        externalDocs: {
            description: 'MCP Streamable HTTP transport',
            url: `https://modelcontextprotocol.io/specification/${MCP_PROTOCOL_VERSION}/basic/transports`,
        },
        tags: [
            {
                name: 'MCP',
                description: 'Model Context Protocol endpoint',
            },
            {
                name: 'Operations',
                description: 'Health, metrics and API description',
            },
        ],
        paths: {
            '/mcp': {
                post: {
                    operationId: 'sendMcpMessage',
                    tags: ['MCP'],
                    summary: 'Send an MCP message',
                    description:
                        'Takes one JSON-RPC message of the Model Context ' +
                        'Protocol. Every request is self-contained: the ' +
                        'server keeps no sessions.\n\n' +
                        `- **${MCP_PROTOCOL_VERSION} clients** send the ` +
                        'protocol version, client info and capabilities in ' +
                        '`params._meta` of every request, plus the ' +
                        '`MCP-Protocol-Version` and `Mcp-Method` headers ' +
                        '(and `Mcp-Name` for calls that name a tool, ' +
                        'resource or prompt). Start with `server/discover`. ' +
                        'The answer is a single `application/json` response.\n' +
                        '- **Older clients** (2025-11-25 back to 2024-11-05) ' +
                        'start with `initialize`. The answer comes as a ' +
                        '`text/event-stream` with one `message` event.\n\n' +
                        'The `Accept` header must list both ' +
                        '`application/json` and `text/event-stream`, and ' +
                        '`Content-Type` must be `application/json`.\n\n' +
                        'Before the message is handled the server checks, in ' +
                        'order: the `Host` header (`ALLOWED_HOSTS`), the ' +
                        '`Origin` header when present (`ALLOWED_ORIGINS`), the ' +
                        'per-IP rate limit (`RATE_LIMIT_MAX` requests every ' +
                        '`RATE_LIMIT_WINDOW_MS`) and the body size ' +
                        '(`MAX_REQUEST_BODY_SIZE`).\n\n' +
                        'Errors of a tool (an invalid specification, Zally ' +
                        'unavailable) are not HTTP errors: they come back as ' +
                        'a `200` whose result has `isError: true`.',
                    parameters: [
                        {
                            name: 'MCP-Protocol-Version',
                            in: 'header',
                            required: false,
                            description:
                                'Protocol version of the request. Required ' +
                                `for ${MCP_PROTOCOL_VERSION}, where it must ` +
                                'match `params._meta`; older clients send ' +
                                'the version they negotiated.',
                            schema: {
                                type: 'string',
                                example: MCP_PROTOCOL_VERSION,
                            },
                        },
                        {
                            name: 'Mcp-Method',
                            in: 'header',
                            required: false,
                            description:
                                `Required for ${MCP_PROTOCOL_VERSION}: the ` +
                                'JSON-RPC `method` of the body, so proxies ' +
                                'can route without parsing it.',
                            schema: { type: 'string', example: 'tools/call' },
                        },
                        {
                            name: 'Mcp-Name',
                            in: 'header',
                            required: false,
                            description:
                                `${MCP_PROTOCOL_VERSION}: the tool, prompt ` +
                                'or resource URI the request names ' +
                                '(`tools/call`, `prompts/get`, ' +
                                '`resources/read`).',
                            schema: {
                                type: 'string',
                                example: 'validate_api_specification',
                            },
                        },
                        {
                            name: 'Origin',
                            in: 'header',
                            required: false,
                            description:
                                'Sent by browsers. When present it must be ' +
                                'one of `ALLOWED_ORIGINS`.',
                            schema: { type: 'string', format: 'uri' },
                        },
                    ],
                    requestBody: {
                        required: true,
                        content: {
                            'application/json': {
                                schema: {
                                    $ref: '#/components/schemas/JsonRpcMessage',
                                },
                                examples: {
                                    callTool: {
                                        summary: `Call a tool (${MCP_PROTOCOL_VERSION})`,
                                        value: {
                                            jsonrpc: '2.0',
                                            id: 1,
                                            method: 'tools/call',
                                            params: {
                                                name: 'validate_api_specification',
                                                arguments: {
                                                    spec: 'openapi: 3.0.3\ninfo:\n  title: Pets\n  version: 1.0.0\npaths: {}\n',
                                                },
                                                _meta: requestEnvelope,
                                            },
                                        },
                                    },
                                    discover: {
                                        summary: `Discover the server (${MCP_PROTOCOL_VERSION})`,
                                        value: {
                                            jsonrpc: '2.0',
                                            id: 1,
                                            method: 'server/discover',
                                            params: { _meta: requestEnvelope },
                                        },
                                    },
                                    initialize: {
                                        summary:
                                            'Initialize (2025-11-25 and older)',
                                        value: {
                                            jsonrpc: '2.0',
                                            id: 1,
                                            method: 'initialize',
                                            params: {
                                                protocolVersion: '2025-06-18',
                                                capabilities: {},
                                                clientInfo: {
                                                    name: 'example-client',
                                                    version: '1.0.0',
                                                },
                                            },
                                        },
                                    },
                                    notification: {
                                        summary: 'Notification (no id)',
                                        value: {
                                            jsonrpc: '2.0',
                                            method: 'notifications/initialized',
                                        },
                                    },
                                },
                            },
                        },
                    },
                    responses: {
                        '200': {
                            description:
                                'The JSON-RPC response. Invalid params ' +
                                '(`-32602`: an unknown tool or rule code, ' +
                                'missing prompt arguments) are JSON-RPC ' +
                                'errors in a `200`, and so is every error ' +
                                'for clients older than ' +
                                `${MCP_PROTOCOL_VERSION}.`,
                            headers: rateLimitHeaders,
                            content: {
                                'application/json': {
                                    schema: {
                                        $ref: '#/components/schemas/JsonRpcResponse',
                                    },
                                    examples: {
                                        toolResult: {
                                            summary: 'Result of a tool call',
                                            value: {
                                                jsonrpc: '2.0',
                                                id: 1,
                                                result: {
                                                    content: [
                                                        {
                                                            type: 'text',
                                                            text: 'Validation completed. Found 1 issues.',
                                                        },
                                                        {
                                                            type: 'text',
                                                            text: '❌ Found 1 issues in API specification:\n\n🔴 1 MUST violation\n  1. [Provide API Identifier] API Identifier should be provided at /info/x-api-id\n\n\nValidation timestamp: 2026-12-10T12:56:37.820Z',
                                                        },
                                                    ],
                                                    structuredContent: {
                                                        violationsCount: 1,
                                                        violations: [
                                                            {
                                                                title: 'Provide API Identifier',
                                                                description:
                                                                    'API Identifier should be provided',
                                                                violationType:
                                                                    'MUST',
                                                                ruleLink:
                                                                    'https://zalando.github.io/restful-api-guidelines/#215',
                                                                paths: [
                                                                    '/info/x-api-id',
                                                                ],
                                                            },
                                                        ],
                                                    },
                                                    resultType: 'complete',
                                                },
                                            },
                                        },
                                        toolError: {
                                            summary:
                                                'A tool that could not do its job',
                                            value: {
                                                jsonrpc: '2.0',
                                                id: 1,
                                                result: {
                                                    content: [
                                                        {
                                                            type: 'text',
                                                            text: 'validate_api_specification failed: The specification is not valid YAML or JSON (syntax error at line 1, column 5); fix it and try again (reference: 1ebcefdf-e477-4ce8-80b7-d6f198f3cda1)',
                                                        },
                                                    ],
                                                    isError: true,
                                                    resultType: 'complete',
                                                },
                                            },
                                        },
                                        invalidParams: {
                                            summary: 'Unknown tool',
                                            value: jsonRpcError(
                                                -32602,
                                                'Tool nope not found',
                                                1
                                            ),
                                        },
                                    },
                                },
                                'text/event-stream': {
                                    schema: {
                                        type: 'string',
                                        description:
                                            'Server-sent events. Each ' +
                                            '`message` event carries one ' +
                                            'JSON-RPC message in its `data` ' +
                                            'field.',
                                    },
                                    example:
                                        'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n',
                                },
                            },
                        },
                        '202': {
                            description:
                                'A notification or a response was accepted. ' +
                                'No body.',
                            headers: rateLimitHeaders,
                        },
                        '400': jsonRpcErrorResponse(
                            'The body is not JSON, not a JSON-RPC message, ' +
                                `or a ${MCP_PROTOCOL_VERSION} request whose ` +
                                'headers and `_meta` envelope are missing or ' +
                                'disagree',
                            {
                                parseError: {
                                    summary: 'Invalid JSON',
                                    value: jsonRpcError(
                                        -32700,
                                        'Parse error: Invalid JSON'
                                    ),
                                },
                                headerMismatch: {
                                    summary: 'Headers and body disagree',
                                    value: {
                                        jsonrpc: '2.0',
                                        error: {
                                            code: -32020,
                                            message:
                                                'Bad Request: the request headers and body disagree: the body names method tools/list but the Mcp-Method header names ping',
                                            data: {
                                                mismatch: {
                                                    header: 'ping',
                                                    body: 'the body names method tools/list but the Mcp-Method header names ping',
                                                },
                                            },
                                        },
                                        id: 1,
                                    },
                                },
                            }
                        ),
                        '404': jsonRpcErrorResponse(
                            `A ${MCP_PROTOCOL_VERSION} request for a method ` +
                                'the server does not have',
                            {
                                methodNotFound: {
                                    summary: 'Unknown method',
                                    value: jsonRpcError(
                                        -32601,
                                        'Method not found',
                                        1
                                    ),
                                },
                            }
                        ),
                        '403': jsonRpcErrorResponse(
                            'The `Host` or `Origin` header is not allowed ' +
                                '(DNS rebinding protection)',
                            {
                                invalidHost: {
                                    summary: 'Host not in ALLOWED_HOSTS',
                                    value: jsonRpcError(
                                        -32000,
                                        'Forbidden: Invalid Host header'
                                    ),
                                },
                                invalidOrigin: {
                                    summary: 'Origin not in ALLOWED_ORIGINS',
                                    value: jsonRpcError(
                                        -32000,
                                        'Forbidden: Invalid origin'
                                    ),
                                },
                            }
                        ),
                        '406': jsonRpcErrorResponse(
                            'The `Accept` header does not list both ' +
                                '`application/json` and `text/event-stream`',
                            {
                                notAcceptable: {
                                    summary: 'Missing Accept types',
                                    value: jsonRpcError(
                                        -32000,
                                        'Not Acceptable: Client must accept both application/json and text/event-stream'
                                    ),
                                },
                            }
                        ),
                        '413': jsonRpcErrorResponse(
                            'The body is larger than `MAX_REQUEST_BODY_SIZE`',
                            {
                                payloadTooLarge: {
                                    summary: 'Body too large',
                                    value: jsonRpcError(
                                        -32000,
                                        'Payload Too Large: Request body must not exceed 4194304 bytes'
                                    ),
                                },
                            }
                        ),
                        '415': jsonRpcErrorResponse(
                            '`Content-Type` is not `application/json`',
                            {
                                unsupportedMediaType: {
                                    summary: 'Wrong content type',
                                    value: jsonRpcError(
                                        -32000,
                                        'Unsupported Media Type: Content-Type must be application/json'
                                    ),
                                },
                            }
                        ),
                        '429': {
                            description:
                                'The client IP made more than ' +
                                '`RATE_LIMIT_MAX` requests in the current ' +
                                'window',
                            headers: {
                                ...rateLimitHeaders,
                                'Retry-After': {
                                    description:
                                        'Seconds until the window resets',
                                    schema: {
                                        type: 'integer',
                                        format: 'int32',
                                        minimum: 0,
                                    },
                                },
                            },
                            content: {
                                'application/json': {
                                    schema: {
                                        $ref: '#/components/schemas/JsonRpcErrorResponse',
                                    },
                                    examples: {
                                        tooManyRequests: {
                                            summary: 'Rate limit exceeded',
                                            value: jsonRpcError(
                                                -32000,
                                                'Too many requests, please retry later'
                                            ),
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                get: methodNotAllowed(
                    'openMcpStream',
                    'Open a server-to-client stream (not supported)'
                ),
                delete: methodNotAllowed(
                    'closeMcpSession',
                    'End a session (not supported)'
                ),
            },
            '/health': {
                get: {
                    operationId: 'getHealth',
                    tags: ['Operations'],
                    summary: 'Check the health of the server and of Zally',
                    description:
                        'Reports whether the server can reach Zally. The ' +
                        'Zally check is one request, without retries, ' +
                        'bounded by `HEALTH_CHECK_REQUEST_TIMEOUT` ' +
                        'milliseconds, and its result is cached for ' +
                        '`HEALTH_CHECK_INTERVAL` milliseconds. Not subject ' +
                        'to the `Host` check, so probes that reach the ' +
                        'server by IP work.',
                    responses: {
                        '200': {
                            description: 'The server and Zally are healthy',
                            content: {
                                'application/json': {
                                    schema: {
                                        $ref: '#/components/schemas/HealthStatus',
                                    },
                                    example: {
                                        status: 'ok',
                                        uptime: 333.54,
                                        timestamp: '2026-12-10T12:45:38.022Z',
                                        services: {
                                            apiLinter: {
                                                status: 'ok',
                                                message:
                                                    'API Linter service is available',
                                                lastChecked:
                                                    '2026-12-10T12:45:30.000Z',
                                            },
                                        },
                                        version: SERVER_INFO.version,
                                    },
                                },
                            },
                        },
                        '500': {
                            description: 'The health check itself failed',
                            content: {
                                'application/json': {
                                    schema: {
                                        $ref: '#/components/schemas/HealthCheckFailure',
                                    },
                                },
                            },
                        },
                        '503': {
                            description: 'Zally is not reachable',
                            content: {
                                'application/json': {
                                    schema: {
                                        $ref: '#/components/schemas/HealthStatus',
                                    },
                                },
                            },
                        },
                    },
                },
            },
            '/metrics': {
                get: {
                    operationId: 'getMetrics',
                    tags: ['Operations'],
                    summary: 'Prometheus metrics',
                    description:
                        'Metrics in the Prometheus text format. When ' +
                        '`METRICS_TOKEN` is set, requests must carry it as a ' +
                        'bearer token. Not subject to the `Host` check.',
                    security: [{}, { metricsToken: [] }],
                    responses: {
                        '200': {
                            description: 'The current metrics',
                            content: {
                                'text/plain': {
                                    schema: { type: 'string' },
                                    example:
                                        '# HELP mcp_requests_total Total MCP requests\n# TYPE mcp_requests_total counter\nmcp_requests_total{status="success"} 42\n',
                                },
                            },
                        },
                        '401': {
                            description:
                                '`METRICS_TOKEN` is set and the request ' +
                                'does not carry it',
                            headers: {
                                'WWW-Authenticate': {
                                    description: 'The expected scheme',
                                    schema: {
                                        type: 'string',
                                        example: 'Bearer realm="metrics"',
                                    },
                                },
                            },
                            content: {
                                'text/plain': {
                                    schema: { type: 'string' },
                                    example: 'Unauthorized',
                                },
                            },
                        },
                        '500': {
                            description: 'The metrics could not be collected',
                            content: {
                                'text/plain': {
                                    schema: { type: 'string' },
                                    example: 'Error generating metrics',
                                },
                            },
                        },
                    },
                },
            },
            [OPENAPI_DOCUMENT_PATH]: {
                get: {
                    operationId: 'getOpenApiDocument',
                    tags: ['Operations'],
                    summary: 'This OpenAPI document',
                    responses: {
                        '200': {
                            description: 'The OpenAPI document',
                            content: {
                                'application/json': {
                                    schema: { type: 'object' },
                                },
                            },
                        },
                    },
                },
            },
        },
        components: {
            securitySchemes: {
                metricsToken: {
                    type: 'http',
                    scheme: 'bearer',
                    description:
                        'The value of `METRICS_TOKEN`. Only required when ' +
                        'it is set.',
                },
            },
            headers: {
                RateLimit: {
                    description:
                        'Requests left in the current window and seconds ' +
                        'until it resets (IETF RateLimit headers, draft 8). ' +
                        'Absent when `RATE_LIMIT_MAX` is 0.',
                    schema: {
                        type: 'string',
                        example: '"100-in-1min"; r=99; t=60',
                    },
                },
                RateLimitPolicy: {
                    description:
                        'The rate limit policy: requests per window. Absent ' +
                        'when `RATE_LIMIT_MAX` is 0.',
                    schema: {
                        type: 'string',
                        example: '"100-in-1min"; q=100; w=60',
                    },
                },
            },
            schemas: {
                JsonRpcId: {
                    description: 'Request id, chosen by the client',
                    oneOf: [{ type: 'string' }, { type: 'integer' }],
                },
                JsonRpcMessage: {
                    type: 'object',
                    description:
                        'A JSON-RPC 2.0 request, or a notification when ' +
                        'there is no `id`. MCP defines the methods and ' +
                        'their params.',
                    required: ['jsonrpc', 'method'],
                    properties: {
                        jsonrpc: { type: 'string', enum: ['2.0'] },
                        id: { $ref: '#/components/schemas/JsonRpcId' },
                        method: {
                            type: 'string',
                            example: 'tools/call',
                        },
                        params: {
                            type: 'object',
                            additionalProperties: true,
                        },
                    },
                },
                JsonRpcResponse: {
                    type: 'object',
                    description:
                        'A JSON-RPC 2.0 response: either `result` or `error`',
                    required: ['jsonrpc', 'id'],
                    properties: {
                        jsonrpc: { type: 'string', enum: ['2.0'] },
                        id: { $ref: '#/components/schemas/JsonRpcId' },
                        result: {
                            type: 'object',
                            additionalProperties: true,
                        },
                        error: { $ref: '#/components/schemas/JsonRpcError' },
                    },
                },
                JsonRpcErrorResponse: {
                    type: 'object',
                    description:
                        'A JSON-RPC 2.0 error. `id` is null when the ' +
                        'request was rejected before its id was read.',
                    required: ['jsonrpc', 'error', 'id'],
                    properties: {
                        jsonrpc: { type: 'string', enum: ['2.0'] },
                        error: { $ref: '#/components/schemas/JsonRpcError' },
                        id: {
                            nullable: true,
                            oneOf: [{ type: 'string' }, { type: 'integer' }],
                        },
                    },
                },
                JsonRpcError: {
                    type: 'object',
                    required: ['code', 'message'],
                    properties: {
                        code: {
                            type: 'integer',
                            format: 'int32',
                            description:
                                'JSON-RPC error code, e.g. `-32700` parse ' +
                                'error, `-32601` method not found, `-32602` ' +
                                'invalid params, `-32000` transport error, ' +
                                '`-32020` headers and body disagree',
                            example: -32602,
                        },
                        message: { type: 'string' },
                        data: {
                            description: 'Extra details, when there are any',
                        },
                    },
                },
                HealthStatus: {
                    type: 'object',
                    required: [
                        'status',
                        'uptime',
                        'timestamp',
                        'services',
                        'version',
                    ],
                    properties: {
                        status: {
                            type: 'string',
                            enum: ['ok', 'unhealthy'],
                        },
                        uptime: {
                            type: 'number',
                            format: 'double',
                            description: 'Seconds since the server started',
                        },
                        timestamp: { type: 'string', format: 'date-time' },
                        services: {
                            type: 'object',
                            required: ['apiLinter'],
                            properties: {
                                apiLinter: {
                                    type: 'object',
                                    required: ['status', 'lastChecked'],
                                    properties: {
                                        status: {
                                            type: 'string',
                                            enum: ['ok', 'unhealthy'],
                                        },
                                        message: { type: 'string' },
                                        lastChecked: {
                                            type: 'string',
                                            description:
                                                'When Zally was last ' +
                                                'checked (ISO 8601), or ' +
                                                '`never`',
                                        },
                                    },
                                },
                            },
                        },
                        version: { type: 'string' },
                    },
                },
                HealthCheckFailure: {
                    type: 'object',
                    required: ['status', 'uptime', 'timestamp'],
                    properties: {
                        status: { type: 'string', enum: ['unhealthy'] },
                        uptime: { type: 'number', format: 'double' },
                        timestamp: { type: 'string', format: 'date-time' },
                    },
                },
            },
        },
    }
}
