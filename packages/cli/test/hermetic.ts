import { beforeEach } from 'vitest'

/**
 * The suite is hermetic about host markers: the harness that runs the tests
 * may set CLAUDECODE, OPENCODE or PI_CODING_AGENT, and the agree gate (R9)
 * reads them. A test that wants a marker stubs it itself; every other test
 * sees a plain terminal.
 */
beforeEach(() => {
  for (const key of ['CLAUDECODE', 'OPENCODE', 'PI_CODING_AGENT']) delete process.env[key]
})
