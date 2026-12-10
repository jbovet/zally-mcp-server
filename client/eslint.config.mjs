// @ts-check
import js from '@eslint/js'
import tsPlugin from '@typescript-eslint/eslint-plugin'

/** ESLint 9 flat config: ESLint and typescript-eslint recommended rules. */
export default [
    { ignores: ['node_modules/', 'dist/', 'coverage/'] },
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
]
