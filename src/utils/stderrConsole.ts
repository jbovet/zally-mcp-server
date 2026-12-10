import { Console } from 'console'

/**
 * Sends every `console` method to stderr. With the stdio transport stdout
 * carries the MCP protocol, and a stray console.log from a dependency (or
 * OpenTelemetry's console exporter and diagnostics) would corrupt it.
 */
globalThis.console = new Console({
    stdout: process.stderr,
    stderr: process.stderr,
})
