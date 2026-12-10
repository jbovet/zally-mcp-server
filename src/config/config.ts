import { CircuitBreakerOptions } from '../circuitbreaker/circuitBreaker'
import { RetryOptions } from '../circuitbreaker/retry'
import { LogLevel } from '../utils/logger'

export interface LoggingConfig {
    level: LogLevel
}

export interface HealthCheckConfig {
    checkIntervalMs: number
    initialCheckTimeoutMs: number
    /** Timeout of the one request a health check makes to Zally, in ms. */
    requestTimeoutMs: number
}

export interface Config {
    environment: 'development' | 'test' | 'production'
    port: number
    url: string
    apiLinter: {
        timeout: number
        retry: Partial<RetryOptions>
        circuitBreaker: Partial<CircuitBreakerOptions>
    }
    logging: LoggingConfig
    healthCheck: HealthCheckConfig
    /** Exact Origin values allowed to call /mcp from a browser. */
    allowedOrigins: string[]
    /**
     * Hostnames (port-agnostic) accepted in the Host header of /mcp requests,
     * to block DNS rebinding. `['*']` disables the check.
     */
    allowedHosts: string[]
    /** Express `trust proxy` setting, needed to see client IPs behind a proxy. */
    trustProxy: boolean | number | string
    /** Largest /mcp request body accepted, in bytes. */
    maxRequestBodySize: number
    /** Per-client-IP limit on /mcp requests. `max: 0` disables it. */
    rateLimit: {
        windowMs: number
        max: number
    }
    metrics: {
        /** When set, /metrics requires `Authorization: Bearer <token>`. */
        token?: string
    }
    /** How long the Zally rule set is cached for tools and resources, in ms. */
    rulesCacheTtlMs: number
}

/**
 * Reads an integer of at least `min` from the environment.
 * @throws Error when the variable is set to anything else
 */
export function readInteger(
    env: NodeJS.ProcessEnv,
    name: string,
    defaultValue: number,
    min = 0
): number {
    const raw = env[name]?.trim()
    if (!raw) {
        return defaultValue
    }
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN
    if (!Number.isSafeInteger(value) || value < min) {
        throw new Error(
            `Invalid value for ${name}: "${raw}" (expected an integer >= ${min})`
        )
    }
    return value
}

/**
 * Reads a comma-separated list from the environment, ignoring blanks.
 */
export function readList(
    env: NodeJS.ProcessEnv,
    name: string,
    defaultValue: string[]
): string[] {
    const raw = env[name]
    if (raw === undefined || raw.trim() === '') {
        return defaultValue
    }
    return raw
        .split(',')
        .map((value) => value.trim())
        .filter((value) => value.length > 0)
}

/**
 * Parses TRUST_PROXY the way Express understands it: `true`/`false`, a hop
 * count, or a list of trusted addresses/subnets.
 */
export function readTrustProxy(
    env: NodeJS.ProcessEnv
): boolean | number | string {
    const raw = env.TRUST_PROXY?.trim()
    if (!raw || raw === 'false') {
        return false
    }
    if (raw === 'true') {
        return true
    }
    if (/^\d+$/.test(raw)) {
        return Number(raw)
    }
    return raw
}

/**
 * Application configuration object.
 * Values are loaded from environment variables with fallbacks.
 * Configuration is optimized for container deployment.
 */
export const config: Config = {
    environment:
        (process.env.NODE_ENV as 'development' | 'test' | 'production') ||
        'development',
    port: parseInt(process.env.PORT || '3000', 10),
    url: process.env.APILINTER_URL || 'http://localhost:8080',
    apiLinter: {
        timeout: parseInt(process.env.APILINTER_TIMEOUT || '10000', 10),
        retry: {
            maxRetries: parseInt(process.env.APILINTER_MAX_RETRIES || '3', 10),
            initialDelayMs: parseInt(
                process.env.APILINTER_INITIAL_DELAY || '500',
                10
            ),
            maxDelayMs: parseInt(process.env.APILINTER_MAX_DELAY || '5000', 10),
        },
        circuitBreaker: {
            failureThreshold: parseInt(
                process.env.APILINTER_FAILURE_THRESHOLD || '5',
                10
            ),
            resetTimeout: parseInt(
                process.env.APILINTER_RESET_TIMEOUT || '30000',
                10
            ),
        },
    },
    logging: {
        level: (process.env.LOG_LEVEL as LogLevel) || LogLevel.INFO,
    },
    healthCheck: {
        checkIntervalMs: parseInt(
            process.env.HEALTH_CHECK_INTERVAL || '60000',
            10
        ), // Default to 1 minute
        initialCheckTimeoutMs: parseInt(
            process.env.HEALTH_CHECK_TIMEOUT || '5000',
            10
        ), // Default to 5 seconds for initial check
        // Below the 3 s timeout of the Docker HEALTHCHECK
        requestTimeoutMs: readInteger(
            process.env,
            'HEALTH_CHECK_REQUEST_TIMEOUT',
            2000,
            1
        ),
    },
    allowedOrigins: readList(process.env, 'ALLOWED_ORIGINS', [
        'http://localhost:3000',
        'http://127.0.0.1:3000',
    ]),
    allowedHosts: readList(process.env, 'ALLOWED_HOSTS', [
        'localhost',
        '127.0.0.1',
        '[::1]',
    ]),
    trustProxy: readTrustProxy(process.env),
    maxRequestBodySize: readInteger(
        process.env,
        'MAX_REQUEST_BODY_SIZE',
        4 * 1024 * 1024,
        1
    ),
    rateLimit: {
        windowMs: readInteger(process.env, 'RATE_LIMIT_WINDOW_MS', 60_000, 1),
        max: readInteger(process.env, 'RATE_LIMIT_MAX', 100),
    },
    metrics: {
        token: process.env.METRICS_TOKEN?.trim() || undefined,
    },
    rulesCacheTtlMs: readInteger(process.env, 'RULES_CACHE_TTL_MS', 300_000),
}
