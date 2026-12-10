import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PACKAGE_JSON_PATH, VERSION, readPackageVersion } from './version'

describe('version', () => {
    const rootPackageJson = path.resolve(__dirname, '..', 'package.json')

    it('is the version of the root package.json', () => {
        expect(PACKAGE_JSON_PATH).toBe(rootPackageJson)
        const { version } = JSON.parse(readFileSync(rootPackageJson, 'utf8'))
        expect(VERSION).toBe(version)
    })

    describe('readPackageVersion', () => {
        let dir: string

        beforeEach(() => {
            dir = mkdtempSync(path.join(tmpdir(), 'version-'))
        })

        afterEach(() => rmSync(dir, { recursive: true, force: true }))

        const write = (content: unknown) => {
            const file = path.join(dir, 'package.json')
            writeFileSync(file, JSON.stringify(content))
            return file
        }

        it('returns the version of a package.json', () => {
            expect(readPackageVersion(write({ version: '2.3.4' }))).toBe(
                '2.3.4'
            )
        })

        it.each([[{}], [{ version: '' }], [{ version: 1 }]])(
            'refuses a package.json without a version: %j',
            (content) => {
                expect(() => readPackageVersion(write(content))).toThrow(
                    'has no version'
                )
            }
        )
    })
})
