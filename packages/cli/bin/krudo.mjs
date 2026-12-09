#!/usr/bin/env node
// The CLI and the feature files it loads are TypeScript that imports siblings by
// their `.js` names, so they need tsx rather than Node's built-in type stripping.
import { register } from 'tsx/esm/api'

register()
const { main } = await import('../src/index.ts')
process.exit(await main(process.argv.slice(2), process.cwd()))
