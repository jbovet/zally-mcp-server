import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * The package.json of the server: one level above the code, both for the
 * compiled server (target/, next to package.json in the Docker image and in
 * the npm package) and for src/ under ts-node and Jest.
 */
export const PACKAGE_JSON_PATH = path.resolve(__dirname, '../package.json')

/** Reads the `version` of a package.json. */
export function readPackageVersion(file = PACKAGE_JSON_PATH): string {
    const { version } = JSON.parse(readFileSync(file, 'utf8')) as {
        version?: unknown
    }
    if (typeof version !== 'string' || version === '') {
        throw new Error(`${file} has no version`)
    }
    return version
}

/**
 * The version of the server, from package.json: the one source for the MCP
 * server info, `/health` and the generated documentation. It does not
 * depend on `npm_package_version`, which only `npm run` sets.
 */
export const VERSION = readPackageVersion()
