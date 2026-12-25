import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/hermetic.ts'],
    // Disable daemon routing for all tests: no test can reach a daemon running on
    // the machine, and no test that calls main() will start one.
    env: {
      KRUDO_DAEMON: 'off',
      KRUDO_CONFIG_HOME: join(tmpdir(), `krudo-cli-suite-${process.pid}-no-model`)
    }
  }
})
