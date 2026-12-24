import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/hermetic.ts'],
    // Disable daemon routing for all tests: no test can reach a daemon running on
    // the machine, and no test that calls main() will start one.
    env: {
      KRUDO_DAEMON: 'off'
    }
  }
})
