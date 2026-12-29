import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['node_modules'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['src/**/*.ts', 'src/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      globals: globals.node,
      parserOptions: { sourceType: 'module' },
    },
  },
)
