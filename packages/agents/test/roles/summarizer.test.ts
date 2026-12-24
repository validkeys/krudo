import { expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import {
  citedPaths,
  isCitedPath,
  renderSummarizerInput,
  SummarizerOutput,
  summarizer,
  type SummarizerInput,
  type SummarizerOutput as Answer
} from '../../src/roles/summarizer.js'

// ---------------------------------------------------------------------------
// A change over three files, and a summary that covers them
// ---------------------------------------------------------------------------

const input: SummarizerInput = {
  target: 'branch:feat/save',
  files: [
    {
      path: 'internal/domain/order.go',
      status: 'M',
      lines: 40,
      diff: '@@ -10,2 +10,6 @@\n+func Save(key string) error {\n+\treturn nil\n+}\n'
    },
    { path: 'internal/domain/order_test.go', status: 'A', lines: 12, diff: '@@ -0,0 +1,12 @@\n+package domain\n' },
    { path: 'internal/storage/old_store.go', status: 'D', diff: '@@ -1,9 +0,0 @@\n-package storage\n' }
  ],
  design: { goal: 'Let the domain save an order', summary: 'The domain saves through a port.' },
  brief: { text: 'Save an order', requirements: ['A shopper can save an order for later'] }
}

const good: Answer = {
  summary: 'The domain gets a `Save` function that the app wires; the old store file is removed.',
  files: [
    { path: 'internal/domain/order.go', digest: 'Declares `Save`, which returns nil for now.' },
    { path: 'internal/domain/order_test.go', digest: 'A test that Save keeps the key.' },
    { path: 'internal/storage/old_store.go', digest: 'Removed: nothing used it.' }
  ]
}

/** A deep copy of the good summary, changed as asked. */
const summary = (change: Partial<Answer>): Answer => ({
  ...(JSON.parse(JSON.stringify(good)) as Answer),
  ...change
})

// ---------------------------------------------------------------------------
// C6: the Summarizer's gate (pure)
// ---------------------------------------------------------------------------

it('a summary that covers exactly the files of the diff passes the gate', () => {
  expect(summarizer.gate(good, input)).toEqual([])
})

it('the Summarizer is a routine role named summarizer', () => {
  expect(summarizer.name).toBe('summarizer')
  expect(summarizer.kind).toBe('routine')
  expect(summarizer.instructions).toContain('Summarizer')
})

it('a file of the diff with no digest is refused, a deleted file too', () => {
  const reasons = summarizer.gate(summary({ files: good.files.slice(0, 2) }), input)
  expect(reasons.join('\n')).toContain('"internal/storage/old_store.go" is in the diff and has no digest')
})

it('a file that is not in the diff is refused', () => {
  const reasons = summarizer.gate(
    summary({ files: [...good.files, { path: 'internal/app/app.go', digest: 'Wires it.' }] }),
    input
  )
  expect(reasons.join('\n')).toContain('"internal/app/app.go" is not a file of the diff')
})

it('a file digested twice is refused; an empty digest never reaches the gate, the schema refuses it', () => {
  const twice = summarizer.gate(summary({ files: [...good.files, good.files[0]!] }), input)
  expect(twice.join('\n')).toContain('"internal/domain/order.go" is digested twice')
  expect(Schema.is(SummarizerOutput)(summary({ files: [{ path: 'internal/domain/order.go', digest: '' }] }))).toBe(
    false
  )
})

it('a path cited in the summary or in a digest that is not in the diff is refused; a word in backticks that is no path is not', () => {
  const inSummary = summarizer.gate(
    summary({ summary: 'It also rewrites `internal/app/app.go` along the way.' }),
    input
  )
  expect(inSummary.join('\n')).toContain('"internal/app/app.go" is cited, and is not a file of the diff')
  const inDigest = summarizer.gate(
    summary({ files: [{ path: 'internal/domain/order.go', digest: 'Calls `pkg/wire.go`.' }, ...good.files.slice(1)] }),
    input
  )
  expect(inDigest.join('\n')).toContain('"pkg/wire.go" is cited, and is not a file of the diff')
  const notAPath = summarizer.gate(summary({ summary: 'It adds `Save` and keeps `Order`.' }), input)
  expect(notAPath).toEqual([])
  const citedFromTheDiff = summarizer.gate(summary({ summary: 'It changes `internal/domain/order.go` only.' }), input)
  expect(citedFromTheDiff).toEqual([])
})

it('a name in code, a package and a url in backticks cite no file: only a path krudo can see is a citation', () => {
  for (const text of [
    'Doubles `cart.total` in `internal/domain/order.go`.',
    'Adds `Effect.gen` and calls `page.goto`.',
    'Moves the test to `@effect/vitest`; the design is at `https://example.dev/design`.'
  ]) {
    expect(summarizer.gate(summary({ summary: text }), input), text).toEqual([])
  }
  const inDigest = summarizer.gate(
    summary({
      files: [{ path: 'internal/domain/order.go', digest: 'Doubles `cart.total` here.' }, ...good.files.slice(1)]
    }),
    input
  )
  expect(inDigest).toEqual([])
})

it('a bare name is a citation only where a file of that name is found', () => {
  expect(isCitedPath('src/app/cart.ts')).toBe(true)
  expect(isCitedPath('cart.total')).toBe(false)
  expect(isCitedPath('@krudo/core')).toBe(false)
  expect(isCitedPath('https://example.dev/x')).toBe(false)
  expect(isCitedPath('domain.ts')).toBe(false)
  expect(isCitedPath('domain.ts', (word) => word === 'domain.ts')).toBe(true)
  expect(citedPaths('See `domain.ts`, `cart.total` and `a/b.ts`.', (word) => word === 'domain.ts')).toEqual([
    'domain.ts',
    'a/b.ts'
  ])
})

it('the render names the target, every file with its hunks, the design and the brief', () => {
  const text = renderSummarizerInput(input)
  for (const word of [
    'branch:feat/save',
    'internal/domain/order.go',
    'M',
    '+func Save(key string) error {',
    'internal/storage/old_store.go',
    'D',
    'Let the domain save an order',
    'A shopper can save an order for later',
    'Save an order'
  ]) {
    expect(text, word).toContain(word)
  }
})
