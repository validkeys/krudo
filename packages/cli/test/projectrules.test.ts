import { describe, it, expect } from 'vitest'
import { builderRules, renderRules } from '@krudo/agents'
import {
  PROJECT_RULES_SECTIONS,
  projectRulesTemplate,
  POINTER_BEGIN,
  POINTER_END,
  pointerBlock,
  upsertBlock
} from '../src/projectrules.js'

describe('PROJECT_RULES_SECTIONS', () => {
  it('has six entries', () => {
    expect(PROJECT_RULES_SECTIONS).toHaveLength(6)
  })

  it('has titles in the order of the spec', () => {
    expect(PROJECT_RULES_SECTIONS.map((s) => s.title)).toEqual([
      'Boundaries',
      'Real and stubbed',
      'Driving the app',
      'Environment',
      'House rules',
      'Approval'
    ])
  })
})

describe('projectRulesTemplate', () => {
  it('has the six headings as ## in the order of the spec and no other ##', () => {
    const text = projectRulesTemplate('my-package')
    const h2Lines = text.split('\n').filter((l) => l.startsWith('## '))
    expect(h2Lines).toHaveLength(6)
    expect(h2Lines.map((l) => l.replace(/^## /, ''))).toEqual([
      'Boundaries',
      'Real and stubbed',
      'Driving the app',
      'Environment',
      'House rules',
      'Approval'
    ])
  })

  it('names the package', () => {
    const text = projectRulesTemplate('my-package')
    expect(text).toContain('my-package')
  })
})

describe('upsertBlock', () => {
  it('with no existing file gives the block alone, ending in a newline', () => {
    const block = '<!-- krudo:begin -->\npointer\n<!-- krudo:end -->'
    const result = upsertBlock(undefined, block)
    expect(result).toBe(`${block}\n`)
  })

  it('a block appended to a file ends the file with a newline', () => {
    const block = `${POINTER_BEGIN}\npointer\n${POINTER_END}`
    expect(upsertBlock('# My AGENTS\n\nSome content.', block)).toBe(`# My AGENTS\n\nSome content.\n\n${block}\n`)
  })

  it('a block that ends the file without a newline gets one', () => {
    const block = `${POINTER_BEGIN}\npointer\n${POINTER_END}`
    expect(upsertBlock(`# My AGENTS\n\n${block}`, block)).toBe(`# My AGENTS\n\n${block}\n`)
  })

  it('upsertBlock twice gives the same text', () => {
    const block = `${POINTER_BEGIN}\npointer\n${POINTER_END}`
    const once = upsertBlock(undefined, block)
    const twice = upsertBlock(once, block)
    expect(twice).toBe(once)
  })

  it('text before and after the markers is kept', () => {
    const before = '# My AGENTS\n\nSome content.\n\n'
    const after = '\n## Another section\n\ncontent\n'
    const existing = `${before}${POINTER_BEGIN}\nold\n${POINTER_END}${after}`
    const block = `${POINTER_BEGIN}\nnew\n${POINTER_END}`
    const result = upsertBlock(existing, block)
    expect(result).toContain(before.trim())
    expect(result).toContain(after.trim())
  })

  it('an older block between the markers is replaced, not doubled', () => {
    const block1 = `${POINTER_BEGIN}\nfirst\n${POINTER_END}`
    const block2 = `${POINTER_BEGIN}\nsecond\n${POINTER_END}`
    const after1 = upsertBlock(undefined, block1)
    const after2 = upsertBlock(after1, block2)
    expect(after2).not.toContain('first')
    expect(after2).toContain('second')
    // Only one begin/end pair
    const beginCount = (after2.match(new RegExp(POINTER_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) ?? [])
      .length
    expect(beginCount).toBe(1)
  })
})

describe('pointerBlock', () => {
  it('names each path provided', () => {
    const block = pointerBlock(['packages/a/krudo/AGENTS.md', 'packages/b/krudo/AGENTS.md'])
    expect(block).toContain('packages/a/krudo/AGENTS.md')
    expect(block).toContain('packages/b/krudo/AGENTS.md')
  })

  it('wraps in POINTER_BEGIN and POINTER_END markers', () => {
    const block = pointerBlock(['some/path.md'])
    expect(block).toContain(POINTER_BEGIN)
    expect(block).toContain(POINTER_END)
  })

  it('says what krudo is and where to start', () => {
    const block = pointerBlock([])
    expect(block).toContain('krudo brief')
    expect(block).toContain('krudo-brief')
    expect(block).toContain('krudo done')
  })

  it('says how to check work in progress', () => {
    const block = pointerBlock([])
    expect(block).toContain('krudo brief review')
    expect(block).toContain('open brief')
  })

  it('names no MCP tool, because each host names them differently', () => {
    const block = pointerBlock([])
    expect(block).not.toMatch(/krudo_[a-z]/)
  })

  it('does not copy the builder rules, which live in the skills and the server instructions', () => {
    const block = pointerBlock([])
    expect(block).not.toContain(renderRules(builderRules))
  })

  it('omits the path section when no paths are given', () => {
    const block = pointerBlock([])
    expect(block).not.toContain('before writing or judging tests')
  })

  it('includes the path section when paths are given', () => {
    const block = pointerBlock(['packages/a/krudo/AGENTS.md'])
    expect(block).toContain('before writing or judging tests')
  })
})
