import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { DOCS_DIR, generateDocs } from './generate'

describe('generated documentation', () => {
    let files: Record<string, string>

    beforeAll(async () => {
        files = await generateDocs()
    })

    it.each(['openapi.json', 'mcp-reference.md'])(
        'docs/%s is up to date (run `npm run docs` to regenerate it)',
        async (name) => {
            const committed = await readFile(
                path.join(DOCS_DIR, name),
                'utf8'
            ).catch(() => '(missing)')

            expect(committed).toBe(files[name])
        }
    )
})
