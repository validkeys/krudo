import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/hermetic.ts'],
    // Many tests run the real binary, or a scripted model port, and the files run in
    // parallel: on a loaded machine a step that takes a second alone takes several,
    // and vitest's default of five seconds then fails a correct run. A test that
    // hangs still fails, thirty seconds later.
    testTimeout: 30_000,
    // Disable daemon routing for all tests: no test can reach a daemon running on
    // the machine, and no test that calls main() will start one.
    env: {
      KRUDO_DAEMON: 'off',
      KRUDO_CONFIG_HOME: join(tmpdir(), `krudo-cli-suite-${process.pid}-no-model`)
    }
  }
})
