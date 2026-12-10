import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { collectMcpSurface, renderMcpReference } from './mcpReference'
import { createOpenApiDocument } from './openapi'

/** Where the generated documentation lives in the repository. */
export const DOCS_DIR = path.resolve(__dirname, '../../docs')

/** The generated documentation files, by file name. */
export async function generateDocs(): Promise<Record<string, string>> {
    return {
        'openapi.json': JSON.stringify(createOpenApiDocument(), null, 4) + '\n',
        'mcp-reference.md': renderMcpReference(await collectMcpSurface()),
    }
}

// `npm run docs` writes the files; a test checks they are up to date.
if (require.main === module) {
    generateDocs()
        .then(async (files) => {
            await mkdir(DOCS_DIR, { recursive: true })
            for (const [name, content] of Object.entries(files)) {
                await writeFile(path.join(DOCS_DIR, name), content)
                console.log(`Wrote docs/${name}`)
            }
        })
        .catch((error) => {
            console.error(error)
            process.exit(1)
        })
}
