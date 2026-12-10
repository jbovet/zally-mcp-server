#!/usr/bin/env node
/**
 * Serves the API Linter MCP server over stdio, for local MCP hosts (Claude
 * Desktop, Claude Code, ...) that launch it as a subprocess.
 *
 * stdout carries the MCP protocol, so everything else, logs included, goes
 * to stderr. The Host/Origin checks and rate limiting of the HTTP server do
 * not apply: the only client is the process that started this one.
 */
// First: keep console output off stdout, then start OpenTelemetry before
// http loads.
import './utils/stderrConsole'
import './instrument'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { loadConfigOrExit } from './config/config'
import { createServices } from './bootstrap'
import { LoggerService, getLogger } from './utils/logger'
import { isTelemetryStarted, shutdownTelemetry } from './telemetry'

const config = loadConfigOrExit()
LoggerService.initialize(config, { stderr: true })
const logger = getLogger()

process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception', {
        error: error.message,
        stack: error.stack,
    })
    process.exit(1)
})
process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', { reason })
})

const { mcpService } = createServices(config, logger)

const handle = serveStdio(() => mcpService.createServer(), {
    onerror: (error) =>
        logger.error('MCP stdio error', {
            error: error.message,
            stack: error.stack,
        }),
})
logger.info('API Linter MCP server running on stdio', {
    openTelemetry: isTelemetryStarted() ? 'enabled' : 'disabled',
})

let closing = false
const shutdown = (reason: string) => {
    if (closing) {
        return
    }
    closing = true
    logger.info(`Shutting down: ${reason}`)
    handle
        .close()
        .catch((error) =>
            logger.error('Error closing the stdio server', { error })
        )
        .then(() => shutdownTelemetry())
        .finally(() => process.exit(0))
}

// The host ends the session by closing stdin (or with a signal).
process.stdin.once('end', () => shutdown('stdin closed'))
process.once('SIGTERM', () => shutdown('SIGTERM'))
process.once('SIGINT', () => shutdown('SIGINT'))
