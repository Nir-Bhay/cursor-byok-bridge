import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/server/tests/**/*.test.ts'],
    exclude: ['src/test/**', 'dist/**', 'node_modules/**'],
    // Global setup: Inject synthetic providers so that the modelId appears in all tests

    // Can hit providersStore reverse index (no more silent anthropic fallback).

    setupFiles: ['src/server/tests/setup.ts'],
  },
})
