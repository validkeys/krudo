import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tools } from '../src/tools.js'

// The README lives at the package root; tests run from the package dir.
const readme = readFileSync(join(import.meta.dirname, '../README.md'), 'utf8')

describe('the mcp README', () => {
  it('the tool table lists every tool in the registry, in order', () => {
    const rows = [...readme.matchAll(/^\| `krudo_([a-z_]+)`/gm)].map((m) => `krudo_${m[1]}`)
    expect(rows, 'README tool table must list every tool').toEqual(tools.map((t) => t.name))
  })
})
