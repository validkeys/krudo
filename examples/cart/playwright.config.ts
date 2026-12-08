import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './features',
  testMatch: '**/*.browser.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    headless: true,
    // Set KRUDO_SLOWMO to slow each action down, for watching a headed run.
    slowMo: Number(process.env.KRUDO_SLOWMO ?? 0),
    trace: 'retain-on-failure'
  }
})
