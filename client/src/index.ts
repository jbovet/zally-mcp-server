import {
    Client,
    StreamableHTTPClientTransport,
    type CallToolResult,
    type StreamableHTTPClientTransportOptions,
} from '@modelcontextprotocol/client'

/** Options for {@link ApiLinterMcpClient}. */
export interface ApiLinterMcpClientOptions {
    /** Client name reported to the server. Default: `api-linter-mcp-client`. */
    clientName?: string
    /** Client version reported to the server. Default: `2.0.0`. */
    clientVersion?: string
    /** Request timeout in milliseconds for tool calls. Default: 60000. */
    timeout?: number
    /** Log connection details, server notifications and errors to the console. */
    debug?: boolean
    /**
     * Custom `fetch` used for every HTTP request (for example to add headers,
     * a proxy, or to call an in-process handler in tests).
     */
    fetch?: StreamableHTTPClientTransportOptions['fetch']
}

/**
 * Client for the API Linter MCP server.
 *
 * Built on the MCP TypeScript SDK v2. It negotiates protocol revision
 * 2026-07-28 with servers that support it and falls back to the 2025
 * `initialize` handshake for older servers.
 *
 * @example
 * ```typescript
 * const client = new ApiLinterMcpClient('http://localhost:3000/mcp')
 * await client.connect()
 *
 * const result = await client.validateApiSpecification(apiSpecContent)
 * console.log(result.violationCount, 'violations found')
 *
 * const score = await client.calculateQualityScore(apiSpecContent)
 * console.log(`${score.value}/10 (${score.rating})`)
 *
 * await client.disconnect()
 * ```
 */
export class ApiLinterMcpClient {
    private client: Client
    private transport: StreamableHTTPClientTransport
    private isConnected = false
    private notificationListeners: ((
        level: string,
        message: string
    ) => void)[] = []

    /**
     * Creates a new API Linter MCP client.
     * @param serverUrl URL of the API Linter MCP endpoint
     * @param options Additional client options
     */
    constructor(
        private serverUrl: string = 'http://localhost:3000/mcp',
        private options: ApiLinterMcpClientOptions = {}
    ) {
        this.client = new Client(
            {
                name: options.clientName || 'api-linter-mcp-client',
                version: options.clientVersion || '2.0.0',
            },
            {
                // Probe server/discover (2026-07-28); fall back to initialize (2025).
                versionNegotiation: { mode: 'auto' },
            }
        )

        this.transport = new StreamableHTTPClientTransport(
            new URL(this.serverUrl),
            options.fetch ? { fetch: options.fetch } : undefined
        )

        this.client.onerror = (error) => {
            if (this.options.debug) {
                console.error('[API Linter MCP Client Error]:', error)
            }
        }

        this.client.setNotificationHandler(
            'notifications/message',
            (notification) => {
                const { level, data } = notification.params
                const message =
                    typeof data === 'string' ? data : JSON.stringify(data)

                for (const listener of this.notificationListeners) {
                    listener(level, message)
                }

                if (this.options.debug) {
                    console.log(`[API Linter MCP ${level}]:`, data)
                }
            }
        )
    }

    /**
     * Connects to the API Linter MCP server.
     * @throws Error if the connection fails
     */
    async connect(): Promise<void> {
        try {
            await this.client.connect(this.transport)
            this.isConnected = true

            if (this.options.debug) {
                console.log(
                    '[API Linter MCP Client]: Connected to',
                    this.serverUrl,
                    'using protocol',
                    this.client.getNegotiatedProtocolVersion()
                )
                console.log(
                    '[API Linter MCP Client]: Server capabilities:',
                    this.client.getServerCapabilities()
                )
            }
        } catch (error) {
            this.isConnected = false
            throw new Error(
                `Failed to connect to API Linter MCP server: ${errorMessage(error)}`,
                { cause: error }
            )
        }
    }

    /**
     * Disconnects from the API Linter MCP server.
     */
    async disconnect(): Promise<void> {
        if (this.isConnected) {
            await this.client.close()
            this.isConnected = false

            if (this.options.debug) {
                console.log('[API Linter MCP Client]: Disconnected from server')
            }
        }
    }

    /**
     * Registers a listener for log notifications from the server.
     * @returns Function that removes the listener
     */
    onNotification(
        listener: (level: string, message: string) => void
    ): () => void {
        this.notificationListeners.push(listener)
        return () => {
            const index = this.notificationListeners.indexOf(listener)
            if (index !== -1) {
                this.notificationListeners.splice(index, 1)
            }
        }
    }

    /** Whether the client is connected. */
    getConnectionStatus(): boolean {
        return this.isConnected
    }

    /**
     * The protocol revision negotiated with the server (for example
     * `2026-07-28`), or `undefined` before connecting.
     */
    getProtocolVersion(): string | undefined {
        return this.client.getNegotiatedProtocolVersion()
    }

    /**
     * Validates an API specification against the linting rules.
     * @param specContent OpenAPI/Swagger specification in JSON or YAML
     * @param ignoreRuleCodes Optional rule codes to ignore (the `code` values from `listRules()`, e.g. '215')
     * @throws Error if the server cannot validate the specification
     */
    async validateApiSpecification(
        specContent: string,
        ignoreRuleCodes?: string[]
    ): Promise<ApiLinterValidationResult> {
        const result = await this.callTool<ValidationOutput>(
            'validate_api_specification',
            {
                spec: specContent,
                ...(ignoreRuleCodes && ignoreRuleCodes.length > 0
                    ? { ignoreRuleCodes }
                    : {}),
            },
            'Error validating API specification'
        )

        const { data } = result
        return {
            message: result.text[0] ?? 'API Specification validation completed',
            violationCount: data.violationsCount,
            validationSuccess: data.violationsCount === 0,
            violations: data.violations.map((violation, i) => ({
                index: i + 1,
                title: violation.title,
                description: violation.description ?? '',
                type: violation.violationType ?? 'UNKNOWN',
                path: violation.paths?.join(', ') ?? '',
                paths: violation.paths ?? [],
                ruleLink: violation.ruleLink,
                startLine: violation.startLine,
                endLine: violation.endLine,
            })),
            rawContent: result.text.join('\n'),
        }
    }

    /**
     * Lists all API linting rules.
     * @throws Error if the request fails
     */
    async listRules(): Promise<ApiLinterRule[]> {
        const { data } = await this.callTool<ListRulesOutput>(
            'list_rules',
            {},
            'Error listing API linting rules'
        )
        return data.rules
    }

    /**
     * Calculates a 0-10 quality score for an API specification based on
     * the severity of its violations.
     * @throws Error if the request fails
     */
    async calculateQualityScore(specContent: string): Promise<ApiQualityScore> {
        const { data } = await this.callTool<ApiQualityScore>(
            'calculate_api_quality_score',
            { spec: specContent },
            'Error calculating API quality score'
        )
        return data
    }

    /**
     * Lists the rule categories (MUST, SHOULD, ...) with their rule counts.
     * @throws Error if the request fails
     */
    async getRuleCategories(): Promise<ApiRuleCategory[]> {
        const { data } = await this.callTool<RuleCategoriesOutput>(
            'get_rule_categories',
            {},
            'Error getting rule categories'
        )
        return data.categories
    }

    /**
     * Builds the `api_design_review` prompt for an API specification. The
     * returned messages are meant to be sent to an LLM.
     * @param specContent OpenAPI/Swagger specification in JSON or YAML
     * @param focusAreas Optional comma-separated focus areas, e.g. "security,naming"
     * @throws Error if the request fails
     */
    async getApiDesignReview(
        specContent: string,
        focusAreas?: string
    ): Promise<ApiDesignReviewResult> {
        this.ensureConnected()

        try {
            const result = await this.client.getPrompt({
                name: 'api_design_review',
                arguments: {
                    specification: specContent,
                    ...(focusAreas ? { focusAreas } : {}),
                },
            })

            return {
                messages: result.messages.map((msg) => ({
                    role: msg.role,
                    content:
                        msg.content.type === 'text'
                            ? msg.content.text
                            : JSON.stringify(msg.content),
                })),
            }
        } catch (error) {
            throw new Error(
                `Error getting API design review: ${errorMessage(error)}`,
                { cause: error }
            )
        }
    }

    /**
     * Ends the HTTP session, if the server keeps one. The API Linter server
     * is stateless, so this is a no-op against it; kept for servers that
     * use 2025-era sessions.
     */
    async terminateSession(): Promise<void> {
        if (!this.isConnected || !this.transport.sessionId) return

        try {
            await this.transport.terminateSession()
            if (this.options.debug) {
                console.log('[API Linter MCP Client]: Session terminated')
            }
        } catch (error) {
            if (this.options.debug) {
                console.log(
                    '[API Linter MCP Client]: Session termination not supported or failed:',
                    error
                )
            }
        }
    }

    /**
     * Calls a tool and returns its `structuredContent` plus its text blocks.
     * Tool execution errors (`isError: true`) and missing structured content
     * are turned into exceptions.
     */
    private async callTool<T>(
        name: string,
        args: Record<string, unknown>,
        errorPrefix: string
    ): Promise<{ data: T; text: string[] }> {
        this.ensureConnected()

        let result: CallToolResult
        try {
            result = await this.client.callTool(
                { name, arguments: args },
                { timeout: this.options.timeout ?? 60000 }
            )
        } catch (error) {
            throw new Error(`${errorPrefix}: ${errorMessage(error)}`, {
                cause: error,
            })
        }

        const text = result.content.flatMap((item) =>
            item.type === 'text' ? [item.text] : []
        )
        if (result.isError) {
            throw new Error(`${errorPrefix}: ${text.join('\n')}`)
        }
        if (result.structuredContent === undefined) {
            throw new Error(
                `${errorPrefix}: the server returned no structured content (it may be older than the 2.x client expects)`
            )
        }
        return { data: result.structuredContent as T, text }
    }

    private ensureConnected(): void {
        if (!this.isConnected) {
            throw new Error(
                'API Linter MCP Client is not connected. Call connect() first.'
            )
        }
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// Server output shapes (the tools' `structuredContent`)
// ---------------------------------------------------------------------------

interface ValidationOutput {
    violationsCount: number
    violations: Array<{
        title: string
        description?: string
        violationType?: string
        ruleLink?: string
        paths?: string[]
        startLine?: number
        endLine?: number
    }>
}

interface ListRulesOutput {
    count: number
    rules: ApiLinterRule[]
}

interface RuleCategoriesOutput {
    count: number
    categories: ApiRuleCategory[]
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** An API linting rule. */
export interface ApiLinterRule {
    /** Unique identifier of the rule (e.g. "215"); pass it in `ignoreRuleCodes` to ignore the rule */
    code: string
    /** Human-readable title of the rule */
    title: string
    /** Type of the rule (MUST, SHOULD, MAY, HINT) */
    type?: string
    /** URL to documentation for the rule */
    url?: string
    /** Whether the rule is currently active */
    isActive?: boolean
}

/** The result of validating an API specification. */
export interface ApiLinterValidationResult {
    /** Summary message from the server */
    message: string
    /** Violations found in the specification */
    violations: ApiLinterViolation[]
    /** Total number of violations */
    violationCount: number
    /** Whether the specification has no violations */
    validationSuccess: boolean
    /** Human-readable report from the server */
    rawContent?: string
}

/** A rule violation in an API specification. */
export interface ApiLinterViolation {
    /** 1-based position of the violation in the list */
    index: number
    /** Title of the violated rule */
    title: string
    /** Description of the violation */
    description: string
    /** Locations where the violation occurred, comma-separated */
    path: string
    /** Locations where the violation occurred */
    paths: string[]
    /** Type of violation (MUST, SHOULD, MAY, HINT) */
    type: string
    /** Link to the violated rule's documentation */
    ruleLink?: string
    /** Start line in the source file (if available) */
    startLine?: number
    /** End line in the source file (if available) */
    endLine?: number
}

/** Quality score of an API specification. */
export interface ApiQualityScore {
    /** 2 (more than 10 MUST), 5 (1-10 MUST), 7 (no MUST, others), 10 (none) */
    value: number
    rating: 'Critical' | 'Poor' | 'Good' | 'Perfect'
    /** Violations per severity */
    breakdown: { must: number; should: number; may: number; hint: number }
    totalViolations: number
    /** True when there are no violations of any kind */
    goalAchieved: boolean
}

/** A rule category with its rule count. */
export interface ApiRuleCategory {
    name: string
    description: string
    ruleCount: number
}

/** The result of an API design review prompt. */
export interface ApiDesignReviewResult {
    /** Messages to send to an LLM to get the design review */
    messages: Array<{
        /** Role of the message (user, assistant) */
        role: string
        /** Content of the message */
        content: string
    }>
}
