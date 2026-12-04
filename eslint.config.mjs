import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['coordinator/dist', 'worker/dist', 'coverage', 'demo/vendor'] },
  js.configs.recommended,
  tseslint.configs.recommended,
);
