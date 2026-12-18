import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './krudo',
  testMatch: '**/*.browser.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  // Per-test ceiling; prevents hanging when features are not yet implemented.
  timeout: 30_000,
  use: {
    headless: true,
    // Per-action ceiling; a missing UI element fails fast rather than waiting 30 s.
    actionTimeout: 5_000,
    // Set KRUDO_SLOWMO to slow each action down, for watching a headed run.
    slowMo: Number(process.env.KRUDO_SLOWMO ?? 0),
    trace: 'retain-on-failure'
  }
})
