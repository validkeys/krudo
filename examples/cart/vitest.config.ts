import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['krudo/**/*.test.ts']
  }
})
