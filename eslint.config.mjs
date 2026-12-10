// @ts-check
import js from '@eslint/js'
import tsPlugin from '@typescript-eslint/eslint-plugin'
import prettierRecommended from 'eslint-plugin-prettier/recommended'

/** ESLint 9 flat config: ESLint and typescript-eslint recommended rules, plus Prettier. */
export default [
    {
        // client/ is a separate package with its own dependencies and config
        ignores: ['node_modules/', 'target/', 'coverage/', 'docs/', 'client/'],
    },
    js.configs.recommended,
    ...tsPlugin.configs['flat/recommended'],
    {
        // CommonJS config files (jest.config.js)
        files: ['**/*.js'],
        languageOptions: {
            sourceType: 'commonjs',
            globals: { module: 'writable', require: 'readonly' },
        },
    },
    prettierRecommended,
]
