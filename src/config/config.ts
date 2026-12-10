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
    /**
     * How long requests in flight get to finish after SIGTERM or SIGINT, in
     * ms, before they are aborted.
     */
    shutdownTimeoutMs: number
}

/**
 * Reads an integer from `min` to `max` from the environment.
 * @throws Error naming the variable when it is set to anything else
 */
export function readInteger(
    env: NodeJS.ProcessEnv,
    name: string,
    defaultValue: number,
    min = 0,
    max = Number.MAX_SAFE_INTEGER
): number {
    const raw = env[name]?.trim()
    if (!raw) {
        return defaultValue
    }
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        const expected =
            max === Number.MAX_SAFE_INTEGER
                ? `an integer >= ${min}`
                : `an integer from ${min} to ${max}`
        throw new Error(
            `Invalid value for ${name}: "${raw}" (expected ${expected})`
        )
    }
    return value
}

/**
 * Reads one of `allowed` from the environment. The match is exact, so a
 * value other tools would not recognize either (`Production`) is rejected.
 * @throws Error naming the variable when it is set to anything else
 */
export function readEnum<T extends string>(
    env: NodeJS.ProcessEnv,
    name: string,
    allowed: readonly T[],
    defaultValue: T
): T {
    const raw = env[name]?.trim()
    if (!raw) {
        return defaultValue
    }
    if (!(allowed as readonly string[]).includes(raw)) {
        throw new Error(
            `Invalid value for ${name}: "${raw}" (expected one of ${allowed.join(', ')})`
        )
    }
    return raw as T
}

/**
 * Reads an absolute http(s) URL from the environment.
 * @throws Error naming the variable when it is set to anything else
 */
export function readUrl(
    env: NodeJS.ProcessEnv,
    name: string,
    defaultValue: string
): string {
    const raw = env[name]?.trim()
    if (!raw) {
        return defaultValue
    }
    let protocol: string | undefined
    try {
        protocol = new URL(raw).protocol
    } catch {
        // Not a URL: reported below
    }
    if (protocol !== 'http:' && protocol !== 'https:') {
        throw new Error(
            `Invalid value for ${name}: "${raw}" (expected an http or https URL)`
        )
    }
    return raw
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
 * Thrown by {@link loadConfig} with every invalid environment variable, so
 * they can all be fixed at once.
 */
export class ConfigError extends Error {
    constructor(readonly problems: string[]) {
        super(problems.join('\n'))
        this.name = 'ConfigError'
    }
}

/**
 * Reads the application configuration from environment variables, with
 * defaults suited to container deployment.
 * @throws ConfigError naming each variable set to an invalid value
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
    const problems: string[] = []
    // Runs a reader that throws, noting the error instead
    const check = <T>(read: () => T, fallback: T): T => {
        try {
            return read()
        } catch (error) {
            problems.push((error as Error).message)
            return fallback
        }
    }
    const integer = (
        name: string,
        defaultValue: number,
        min = 0,
        max?: number
    ) =>
        check(
            () => readInteger(env, name, defaultValue, min, max),
            defaultValue
        )

    const config: Config = {
        environment: check(
            () =>
                readEnum(
                    env,
                    'NODE_ENV',
                    ['development', 'test', 'production'],
                    'development'
                ),
            'development'
        ),
        port: integer('PORT', 3000, 1, 65_535),
        url: check(
            () => readUrl(env, 'APILINTER_URL', 'http://localhost:8080'),
            ''
        ),
        apiLinter: {
            timeout: integer('APILINTER_TIMEOUT', 10_000, 1),
            retry: {
                maxRetries: integer('APILINTER_MAX_RETRIES', 3),
                initialDelayMs: integer('APILINTER_INITIAL_DELAY', 500),
                maxDelayMs: integer('APILINTER_MAX_DELAY', 5000),
            },
            circuitBreaker: {
                failureThreshold: integer('APILINTER_FAILURE_THRESHOLD', 5, 1),
                resetTimeout: integer('APILINTER_RESET_TIMEOUT', 30_000, 1),
            },
        },
        logging: {
            level: check(
                () =>
                    readEnum(
                        env,
                        'LOG_LEVEL',
                        Object.values(LogLevel),
                        LogLevel.INFO
                    ),
                LogLevel.INFO
            ),
        },
        healthCheck: {
            checkIntervalMs: integer('HEALTH_CHECK_INTERVAL', 60_000, 1),
            // How long startup waits for the initial health check
            initialCheckTimeoutMs: integer('HEALTH_CHECK_TIMEOUT', 5000, 1),
            // Below the 3 s timeout of the Docker HEALTHCHECK
            requestTimeoutMs: integer('HEALTH_CHECK_REQUEST_TIMEOUT', 2000, 1),
        },
        allowedOrigins: readList(env, 'ALLOWED_ORIGINS', [
            'http://localhost:3000',
            'http://127.0.0.1:3000',
        ]),
        allowedHosts: readList(env, 'ALLOWED_HOSTS', [
            'localhost',
            '127.0.0.1',
            '[::1]',
        ]),
        trustProxy: readTrustProxy(env),
        maxRequestBodySize: integer(
            'MAX_REQUEST_BODY_SIZE',
            4 * 1024 * 1024,
            1
        ),
        rateLimit: {
            windowMs: integer('RATE_LIMIT_WINDOW_MS', 60_000, 1),
            max: integer('RATE_LIMIT_MAX', 100),
        },
        metrics: {
            token: env.METRICS_TOKEN?.trim() || undefined,
        },
        rulesCacheTtlMs: integer('RULES_CACHE_TTL_MS', 300_000),
        shutdownTimeoutMs: integer('SHUTDOWN_TIMEOUT_MS', 5000),
    }

    if (problems.length > 0) {
        throw new ConfigError(problems)
    }
    return config
}

/**
 * Loads the configuration for an entry point. On invalid values, prints them
 * to stderr and exits with status 1: the logger, whose level and format come
 * from this configuration, is not available yet.
 */
export function loadConfigOrExit(env: NodeJS.ProcessEnv = process.env): Config {
    try {
        return loadConfig(env)
    } catch (error) {
        if (!(error instanceof ConfigError)) {
            throw error
        }
        process.stderr.write(
            `Invalid configuration, not starting:\n${error.problems
                .map((problem) => `  ${problem}\n`)
                .join('')}`
        )
        process.exit(1)
    }
}
