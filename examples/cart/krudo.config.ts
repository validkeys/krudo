import { defineConfig } from '@krudo/core'
import { App } from './krudo/executors/app.js'
import { Api } from './krudo/executors/api.js'
import { Web } from './krudo/executors/web.js'
import { apiEnv, webEnv } from './krudo/env.js'
import { Postgres } from './krudo/applications.js'

export default defineConfig({
  services: [
    {
      tag: Postgres as any,
      layer: Postgres.Live,
      env: {
        KRUDO_DATABASE_URL: (pg: { readonly connectionString: string }) => pg.connectionString
      }
    }
  ],
  runners: [
    { runner: 'vitest', tags: [App, Api], executors: apiEnv },
    { runner: 'playwright', tags: [Web], executors: webEnv }
  ],
  designs: {
    sources: {
      agentLsp: {
        command: 'agent-lsp',
        // TS 7 ships without tsserver.js, which typescript-language-server requires.
        // Pass the TS 6 path via agent-lsp's --config file (initialization_options.tsserver.path).
        // The config file is relative to the krudo root (cwd when agent-lsp is started).
        args: ['--config', 'krudo/agent-lsp.json']
      }
    }
  }
})
