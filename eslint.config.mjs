import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist', 'coordinator/dist', 'worker/dist', 'cli/dist', 'coverage', 'demo/vendor'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  // The adapters and the test fixtures run in Node, and the CommonJS fixtures load Jest's globals with require.
  { files: ['**/*.mjs', '**/*.cjs'], languageOptions: { globals: globals.node } },
  {
    files: ['**/*.cjs'],
    languageOptions: { sourceType: 'commonjs' },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
);
