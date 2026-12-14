# API Linter MCP Client

A TypeScript client library for interacting with the API Linter service via the Model Context Protocol (MCP).

## Overview

This client allows you to easily integrate with API Linter services that expose their functionality through the Model Context Protocol (MCP). It provides a simple, type-safe interface to:

- Validate API specifications against linting rules
- List available linting rules and rule categories
- Calculate a 0-10 API quality score
- Get AI-powered API design reviews

Version 2 is built on the MCP TypeScript SDK v2. It negotiates MCP protocol revision
2026-07-28 with servers that support it and falls back to the 2025 `initialize`
handshake for older servers. Results come from the tools' `structuredContent`, so
they no longer depend on the wording of the server's text output.

## Installation

The package is not published to a registry yet: build it from this repository, then install it from the local folder. Installing runs `prepare`, which builds `dist/`.

```bash
git clone https://github.com/jbovet/zally-mcp-server.git
cd zally-mcp-server/client
npm install
```

In your project, install it with its peer dependency, `@modelcontextprotocol/client` (v2). It needs Node.js 22.15 or later:

```bash
npm install /path/to/zally-mcp-server/client @modelcontextprotocol/client
```

## Basic Usage

```typescript
import { ApiLinterMcpClient } from 'zally-mcp-server-sdk'

// Create a client instance
const client = new ApiLinterMcpClient('http://localhost:3000/mcp', {
    debug: true,
    timeout: 30000, // 30 seconds timeout
})

// Connect to the server
await client.connect()

// Validate an API specification
const specContent = '...' // Your OpenAPI/Swagger content
const result = await client.validateApiSpecification(specContent)

console.log(`Validation result: ${result.message}`)
console.log(`Found ${result.violationCount} violations`)

// List available rules
const rules = await client.listRules()
console.log(`Found ${rules.length} rules`)

// Quality score and rule categories
const score = await client.calculateQualityScore(specContent)
console.log(`Quality: ${score.value}/10 (${score.rating})`)
const categories = await client.getRuleCategories()

// Get an API design review
const review = await client.getApiDesignReview(specContent, 'security,naming')
console.log('API Design Review prompt generated')

// Disconnect when done
await client.disconnect()
```

## Advanced Features

### Listening for Notifications

The client can receive notifications from the server about the validation process or other events:

```typescript
const removeListener = client.onNotification((level, message) => {
    console.log(`[${level.toUpperCase()}] ${message}`)
})

// When you're done listening:
removeListener()
```

### Session Management

The API Linter MCP server is stateless, so there is no session to clean up.
`terminateSession()` only does something against servers that keep 2025-era
sessions.

### Error Handling

The client wraps errors with descriptive messages. Tool execution errors reported by
the server (`isError: true`, for example when the linter backend is down) are thrown
as exceptions too:

```typescript
try {
    await client.validateApiSpecification(specContent)
} catch (error) {
    console.error('Validation error:', error.message)
}
```

## Development

### Building the Library

```bash
# Install dependencies
npm install

# Build the library
npm run build
```

### Running Tests

The library includes a comprehensive test suite built with Jest:

```bash
# Run all tests
npm test

# Run tests with coverage
npm test -- --coverage

# Run tests in watch mode
npm test -- --watch
```

### Running the Example

To see a practical example of using the client:

```bash
# Run the example script
npm run example
```

This will connect to a local API Linter MCP server (if available) and demonstrate the main features of the client.

## API Reference

### `ApiLinterMcpClient`

#### Constructor

```typescript
constructor(
  serverUrl: string = 'http://localhost:3000/mcp',
  options?: {
    clientName?: string;
    clientVersion?: string;
    timeout?: number;
    debug?: boolean;
    fetch?: typeof fetch; // custom fetch for every HTTP request
  }
)
```

#### Methods

- `connect(): Promise<void>` - Connects to the API Linter MCP server
- `disconnect(): Promise<void>` - Disconnects from the server
- `getConnectionStatus(): boolean` - Checks if the client is connected
- `getProtocolVersion(): string | undefined` - The negotiated MCP protocol revision
- `onNotification(listener: (level: string, message: string) => void): () => void` - Registers a notification listener
- `validateApiSpecification(specContent: string, ignoreRuleCodes?: string[]): Promise<ApiLinterValidationResult>` - Validates an API specification against all active rules except the ones in `ignoreRuleCodes`, using the `code` values from `listRules()` (e.g. `'215'`)
- `listRules(): Promise<ApiLinterRule[]>` - Lists all available API linting rules
- `calculateQualityScore(specContent: string): Promise<ApiQualityScore>` - Calculates a 0-10 quality score
- `getRuleCategories(): Promise<ApiRuleCategory[]>` - Lists rule categories with rule counts
- `getApiDesignReview(specContent: string, focusAreas?: string): Promise<ApiDesignReviewResult>` - Gets an AI-powered design review
- `terminateSession(): Promise<void>` - Ends the HTTP session on servers that keep one (no-op against the API Linter server)

### Types

#### `ApiLinterValidationResult`

```typescript
interface ApiLinterValidationResult {
    message: string
    violations: ApiLinterViolation[]
    violationCount: number
    validationSuccess: boolean
    rawContent?: string
}
```

#### `ApiLinterViolation`

```typescript
interface ApiLinterViolation {
    index: number
    title: string
    description: string
    path: string // comma-separated paths
    paths: string[]
    type: string
    ruleLink?: string
    startLine?: number
    endLine?: number
}
```

#### `ApiQualityScore`

```typescript
interface ApiQualityScore {
    value: number // 2, 5, 7 or 10
    rating: 'Critical' | 'Poor' | 'Good' | 'Perfect'
    breakdown: { must: number; should: number; may: number; hint: number }
    totalViolations: number
    goalAchieved: boolean
}
```

#### `ApiRuleCategory`

```typescript
interface ApiRuleCategory {
    name: string
    description: string
    ruleCount: number
}
```

#### `ApiLinterRule`

```typescript
interface ApiLinterRule {
    code: string // e.g. '215'; pass it in ignoreRuleCodes to ignore the rule
    title: string
    type?: string
    url?: string
    isActive?: boolean
}
```

#### `ApiDesignReviewResult`

```typescript
interface ApiDesignReviewResult {
    messages: Array<{
        role: string
        content: string
    }>
}
```

## Troubleshooting

### Common Issues

1. **Connection failures**: Ensure the API Linter MCP server is running and accessible at the specified URL.

2. **Timeout errors**: For large API specifications, you may need to increase the timeout value when creating the client.

3. **"the server returned no structured content"**: the server predates structured tool output. Upgrade the API Linter MCP server, or use version 1.x of this client.

## Migrating from 1.x

- Peer dependency: `@modelcontextprotocol/sdk` was replaced by `@modelcontextprotocol/client` (v2). Node.js 22.15 or later is required.
- Results are read from `structuredContent` instead of parsing the text output. `ApiLinterViolation.type` now always holds the violation's own severity, and `paths` and `ruleLink` were added.
- `ApiLinterRule.wmRuleId` was replaced by `code`, the rule identifier Zally uses.
- The second argument of `validateApiSpecification` is `ignoreRuleCodes`: rule codes to skip. It is sent to the server as `ignoreRuleCodes` (the tool still accepts the deprecated `ruleIds`).
- Tool errors reported by the server now throw instead of returning an empty result.
- `validationSuccess` is always set.
- New methods: `calculateQualityScore`, `getRuleCategories`, `getProtocolVersion`.

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Install dependencies (`npm install`)
4. Make your changes
5. Run tests to ensure they pass (`npm test`)
6. Commit your changes (`git commit -m 'Add some amazing feature'`)
7. Push to the branch (`git push origin feature/amazing-feature`)
8. Open a Pull Request

## License

MIT
