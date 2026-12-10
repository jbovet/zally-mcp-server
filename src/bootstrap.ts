import { Config } from './config/config'
import { ApiLinterHTTPClient } from './utils/apiLinterHttpClient'
import { ApiLinterRepository } from './repositories/apiLinterRepository'
import { ApiLinterService } from './services/apiLinterService'
import { McpService } from './services/mcpService'
import { AppLogger } from './utils/logger'

/**
 * Wires the API Linter client, repository and services. Shared by the HTTP
 * (server.ts) and stdio (stdio.ts) entry points.
 */
export function createServices(config: Config, logger: AppLogger) {
    const apiLinterHttpClient = new ApiLinterHTTPClient(config.url, {
        timeout: config.apiLinter.timeout,
        retryOptions: config.apiLinter.retry,
        circuitBreakerOptions: config.apiLinter.circuitBreaker,
        logger,
    })
    const apiLinterRepository = new ApiLinterRepository(apiLinterHttpClient)
    const apiLinterService = new ApiLinterService(apiLinterRepository, logger, {
        rulesCacheTtlMs: config.rulesCacheTtlMs,
    })
    const mcpService = new McpService(apiLinterService, logger)

    return { apiLinterService, mcpService }
}
