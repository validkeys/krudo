import { defineConfig } from '@krudo/core'
import { App } from './krudo/executors/app.js'
import { Api } from './krudo/executors/api.js'
import { Web } from './krudo/executors/web.js'
import { apiEnv, webEnv } from './krudo/env.js'

export default defineConfig([
  { runner: 'vitest', tags: [App, Api], executors: apiEnv },
  { runner: 'playwright', tags: [Web], executors: webEnv }
])
