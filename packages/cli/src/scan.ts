import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { type Language, languageOf, parseTree, queryTree, type SyntaxNode } from './syntax.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A scan rule that needs no model. */
export type ScanRule = 'skipped-test' | 'stub' | 'sleep' | 'retry' | 'implementation-check' | 'tautology'

/** One rule broken at a specific line. */
export interface Finding {
  readonly rule: ScanRule
  readonly file: string
  /** 1-based line number. */
  readonly line: number
  /** What was found, in plain words. */
  readonly message: string
}

// ---------------------------------------------------------------------------
// Line patterns
//
// The floor under the syntax tree in TypeScript and JavaScript: a file that
// does not parse is read this way for all six fouls. A file that parses is
// read from the tree only.
// ---------------------------------------------------------------------------

// Strips a line-comment from text, returning the code part only.
// Comments start with // (outside strings, but we approximate: strip from //).
// This catches `// krudo-stub:` and similar.
const stripLineComment = (line: string): [code: string, comment: string | undefined] => {
  const idx = line.indexOf('//')
  if (idx === -1) return [line, undefined]
  return [line.slice(0, idx), line.slice(idx)]
}

/** A rule a reason on a comment can excuse, and the marker that carries the reason: krudo-stub, krudo-wait or krudo-impl. */
type Excusable = 'stub' | 'sleep' | 'implementation-check'

const MARKER: Readonly<Record<Excusable, string>> = {
  stub: 'krudo-stub:',
  sleep: 'krudo-wait:',
  'implementation-check': 'krudo-impl:'
}

/** True when a line carries the rule's marker with a reason after it. */
const hasReason = (line: string, kind: Excusable): boolean => {
  const marker = MARKER[kind]
  const trimmed = line.trim()
  if (!trimmed.includes(marker)) return false
  const after = trimmed.slice(trimmed.indexOf(marker) + marker.length).trim()
  return after.length > 0
}

/** True when a line (or the previous line) carries the rule's marker with a reason. */
const isJustified = (lines: ReadonlyArray<string>, lineIdx: number, kind: Excusable): boolean => {
  const [, comment] = stripLineComment(lines[lineIdx] ?? '')
  if (comment !== undefined && hasReason(comment, kind)) return true
  return lineIdx > 0 && hasReason(lines[lineIdx - 1] ?? '', kind)
}

// ---------------------------------------------------------------------------
// Patterns for each rule
// ---------------------------------------------------------------------------

// skipped-test: it.skip, describe.skip, test.skip, test.fixme, skip: true, x-prefixed forms.
const SKIP_PATTERNS = [
  /\bit\.skip\b/,
  /\bdescribe\.skip\b/,
  /\btest\.skip\b/,
  /\btest\.fixme\b/,
  /\bskip:\s*true\b/,
  /\bxtest\b/,
  /\bxit\b/,
  /\bxdescribe\b/
]

// stub: vi.mock, vi.fn, vi.spyOn, jest.*, sinon, nock, stub()
const STUB_PATTERNS = [
  /\bvi\.mock\b/,
  /\bvi\.fn\b/,
  /\bvi\.spyOn\b/,
  /\bjest\.fn\b/,
  /\bjest\.mock\b/,
  /\bjest\.spyOn\b/,
  /\bsinon\b/,
  /\b\.stub\(\)/,
  /\bnock\b/
]

// sleep: Effect.sleep, .sleep(), waitForTimeout, setTimeout
const SLEEP_PATTERNS = [/\bEffect\.sleep\b/, /\b\.sleep\(/, /\bwaitForTimeout\b/, /\bsetTimeout\b/]

// retry: Effect.retry, retries:, .retry(, retry: ...
const RETRY_PATTERNS = [/\bEffect\.retry\b/, /\bretries\s*:/, /\bretries\s*=\s*\d/, /\b\.retry\(/, /\bretry\s*:/]

// implementation-check: SQL text or query calls, mock assertion (.toHaveBeenCalled)
const IMPL_PATTERNS = [
  /\bSELECT\b/,
  /\bINSERT\b/,
  /\bUPDATE\b/,
  /\bDELETE FROM\b/,
  /\.toHaveBeenCalled/,
  /\.toHaveBeenCalledWith/,
  /\.toHaveBeenCalledTimes/
]

// tautology: value compared with itself (a, a), expect(true), expect(false)
const TAUTOLOGY_PATTERNS = [
  /\bassert\.\w+\(\s*(\w+)\s*,\s*\1\s*\)/, // assert.equal(x, x)
  /\bexpect\(\s*true\s*\)(?!\.\w)/, // expect(true) with no method call
  /\bexpect\(\s*false\s*\)(?!\.\w)/ // expect(false) with no method call
]

// ---------------------------------------------------------------------------
// The same fouls as syntax trees (F6)
//
// Each query captures the foul as `@foul`, on the node whose first line the
// finding names. A text predicate sits inside its pattern's parentheses.
// The reach: skipped-test, sleep and stub in every language krudo reads;
// retry in TypeScript, JavaScript and Go; implementation-check and
// tautology in TypeScript and JavaScript only.
// ---------------------------------------------------------------------------

/** The languages whose tests are written on `it`, `test`, `describe` and `specify`. */
const SCRIPTS: ReadonlyArray<Language> = ['ts', 'js']

const DECLARED_ON = '^(it|test|describe|specify)$'

/** A test that does not run: skipped, the only one run, a placeholder, or fixed-later. */
const TS_SKIP = `
(call_expression
  function: (member_expression object: (identifier) @obj property: (property_identifier) @via)
  (arguments)
  (#match? @obj "${DECLARED_ON}")
  (#match? @via "^(skip|only|todo|fixme)$")) @foul
(call_expression
  function: (call_expression
    function: (member_expression
      object: (member_expression object: (identifier) @obj property: (property_identifier) @via)
      property: (property_identifier)))
  (#match? @obj "${DECLARED_ON}")
  (#match? @via "^(skip|only)$")) @foul
(call_expression
  function: (call_expression
    function: (member_expression object: (identifier) @obj property: (property_identifier) @via))
  (#match? @obj "${DECLARED_ON}")
  (#match? @via "^(skipIf|runIf)$")) @foul
(call_expression function: (identifier) @fn (arguments) (#match? @fn "^(xit|xtest|xdescribe|xspecify)$")) @foul
(pair key: (property_identifier) @skip value: (true) (#eq? @skip "skip")) @foul
`

const TS_STUB = `
(call_expression
  function: (member_expression object: (identifier) @obj property: (property_identifier) @prop)
  (#eq? @obj "vi")
  (#match? @prop "^(mock|fn|spyOn|doMock)$")) @foul
(call_expression
  function: (member_expression object: (identifier) @obj property: (property_identifier) @prop)
  (#eq? @obj "jest")
  (#match? @prop "^(fn|mock|spyOn)$")) @foul
(call_expression function: (member_expression property: (property_identifier) @prop) (#eq? @prop "stub")) @foul
((identifier) @foul (#match? @foul "^(sinon|nock)$"))
`

const TS_TAUTOLOGY = `
(call_expression function: (identifier) @fn (arguments (true)) (#eq? @fn "expect")) @foul
(call_expression function: (identifier) @fn (arguments (false)) (#eq? @fn "expect")) @foul
(call_expression
  function: (member_expression object: (identifier) @obj)
  (arguments (identifier) @a (identifier) @b)
  (#eq? @obj "assert")
  (#eq? @a @b)) @foul
`

/** A wait in a test: a sleep or a timeout called on anything, or a timer. */
const TS_SLEEP = `
(call_expression
  function: (member_expression property: (property_identifier) @via)
  (#match? @via "^(sleep|waitForTimeout|setTimeout)$")) @foul
(call_expression function: (identifier) @fn (arguments) (#match? @fn "^(sleep|setTimeout)$")) @foul
`

/** A retry: Effect.retry written or called, a retry called on anything, a count of retries, a retry or retries key. */
const TS_RETRY = `
(member_expression
  object: (identifier) @obj
  property: (property_identifier) @via
  (#eq? @obj "Effect")
  (#eq? @via "retry")) @foul
(call_expression
  function: (member_expression property: (property_identifier) @via)
  (#eq? @via "retry")) @foul
(pair key: (property_identifier) @key (#match? @key "^(retry|retries)$")) @foul
(pair key: (string (string_fragment) @key) (#match? @key "^(retry|retries)$")) @foul
(variable_declarator name: (identifier) @name (#eq? @name "retries")) @foul
(assignment_expression left: (identifier) @name (#eq? @name "retries")) @foul
`

/** SQL words as they are written in a string or a template, and an assertion on a mock. The query reads `\\b` as the regex's `\b`, so each is written twice. */
const SQL_WORDS = String.raw`\\b(SELECT|INSERT|UPDATE|DELETE FROM)\\b`
const TS_IMPLEMENTATION_CHECK = `
(string (string_fragment) @frag (#match? @frag "${SQL_WORDS}")) @foul
((template_string) @foul (#match? @foul "${SQL_WORDS}"))
(call_expression
  function: (member_expression property: (property_identifier) @via)
  (#match? @via "^toHaveBeenCalled")) @foul
`

const GO_SKIP = `
(call_expression
  function: (selector_expression operand: (identifier) @recv field: (field_identifier) @method)
  (#match? @recv "^(t|b|f)$")
  (#match? @method "^(Skip|Skipf|SkipNow)$")) @foul
`

/** A wait in a Go test: time.Sleep, and nothing else. */
const GO_SLEEP = `
(call_expression
  function: (selector_expression operand: (identifier) @pkg field: (field_identifier) @fn)
  (#eq? @pkg "time")
  (#eq? @fn "Sleep")) @foul
`

/** A retry in a Go test: a retry-named helper, bare or through its package. */
const GO_RETRY = `
(call_expression
  function: (selector_expression operand: (identifier) @pkg)
  (#eq? @pkg "retry")) @foul
(call_expression function: (identifier) @fn (#eq? @fn "retry")) @foul
`

/** A stub boundary in a Go test: a New-named constructor on httptest, gomock or a mock-named package. */
const GO_STUB = `
(call_expression
  function: (selector_expression operand: (identifier) @pkg field: (field_identifier) @fn)
  (#match? @pkg "^(httptest|gomock|mocks|mock|minimock)$")
  (#match? @fn "^New")) @foul
`

/** The decorator's last name is the one that says the test does not run: `@unittest.skip`, `@pytest.mark.skip`, `@pytest.mark.xfail`. */
const PY_SKIP = `
(decorator
  (call function: (attribute attribute: (identifier) @name) (argument_list))
  (#match? @name "^(skip|skipIf|skipUnless|xfail)$")) @foul
(decorator
  (attribute attribute: (identifier) @name)
  (#match? @name "^(skip|skipIf|skipUnless|xfail)$")) @foul
`

/** A wait in a Python test: a sleep or a page wait, named by the attribute it is called through. */
const PY_SLEEP = `
(call
  function: (attribute attribute: (identifier) @fn)
  (#match? @fn "^(sleep|wait_for_timeout)$")) @foul
(call function: (identifier) @fn (#eq? @fn "sleep")) @foul
`

/** A stub boundary in a Python test: mock vocabulary on any receiver, a bare patch or MagicMock, and anything the monkeypatch fixture receives. */
const PY_STUB = `
(call
  function: (attribute attribute: (identifier) @fn)
  (#match? @fn "^(Mock|MagicMock|AsyncMock|patch)$")) @foul
(call
  function: (identifier) @fn
  (#match? @fn "^(patch|MagicMock)$")) @foul
(call
  function: (attribute object: (identifier) @recv)
  (#eq? @recv "monkeypatch")) @foul
`

const NOT_RUN = '^(Ignore|Disabled)$'

/** `@Ignore` (JUnit 4) and `@Disabled` (JUnit 5), written short or in full. */
const JAVA_SKIP = `
(modifiers (marker_annotation name: (identifier) @ann) (#match? @ann "${NOT_RUN}")) @foul
(modifiers (annotation name: (identifier) @ann) (#match? @ann "${NOT_RUN}")) @foul
(modifiers (marker_annotation name: (scoped_identifier name: (identifier) @ann)) (#match? @ann "${NOT_RUN}")) @foul
(modifiers (annotation name: (scoped_identifier name: (identifier) @ann)) (#match? @ann "${NOT_RUN}")) @foul
`

/** A wait in a Java test: an invocation named sleep, on anything — `Thread.sleep`, a static-import `sleep`, `receiver.sleep`. */
const JAVA_SLEEP = `
(method_invocation name: (identifier) @fn (#eq? @fn "sleep")) @foul
`

/** A stub boundary in a Java test: the Mockito vocabulary — any call on Mockito, a bare mock, mockStatic, when, verify or spy — and the `@Mock` annotation, short or in full. */
const JAVA_STUB = `
(method_invocation object: (identifier) @obj (#eq? @obj "Mockito")) @foul
(method_invocation name: (identifier) @fn (#match? @fn "^(mock|mockStatic|when|verify|spy)$")) @foul
(modifiers (marker_annotation name: (identifier) @ann) (#eq? @ann "Mock")) @foul
(modifiers (annotation name: (identifier) @ann) (#eq? @ann "Mock")) @foul
(modifiers (marker_annotation name: (scoped_identifier name: (identifier) @ann)) (#eq? @ann "Mock")) @foul
(modifiers (annotation name: (scoped_identifier name: (identifier) @ann)) (#eq? @ann "Mock")) @foul
`

const KOTLIN_SKIP = `
(annotation (user_type (identifier) @ann) (#match? @ann "${NOT_RUN}")) @foul
(annotation (constructor_invocation (user_type (identifier) @ann)) (#match? @ann "${NOT_RUN}")) @foul
(annotation (user_type (user_type) (identifier) @ann) (#match? @ann "${NOT_RUN}")) @foul
(annotation (constructor_invocation (user_type (user_type) (identifier) @ann)) (#match? @ann "${NOT_RUN}")) @foul
`

/** A wait in a Kotlin test: a call whose last member is sleep, bare or through any receiver. */
const KOTLIN_SLEEP = `
(call_expression
  (navigation_expression
    (identifier) @recv
    (identifier) @fn)
  (#eq? @fn "sleep")) @foul
(call_expression
  (navigation_expression
    (navigation_expression)
    (identifier) @fn)
  (#eq? @fn "sleep")) @foul
(call_expression (identifier) @fn (#eq? @fn "sleep")) @foul
`

/** A stub boundary in a Kotlin test: the Mockito names as a call's last member or bare, the mockk and every vocabulary bare, and the `@Mock` annotation, short or in full. */
const KOTLIN_STUB = `
(call_expression
  (navigation_expression
    (identifier) @recv
    (identifier) @fn)
  (#match? @fn "^(mock|when|verify|spy)$")) @foul
(call_expression
  (navigation_expression
    (navigation_expression)
    (identifier) @fn)
  (#match? @fn "^(mock|when|verify|spy)$")) @foul
(call_expression
  (identifier) @fn
  (#match? @fn "^(mock|when|verify|spy|mockk|coMockk|every|coEvery)$")) @foul
(annotation (user_type (identifier) @ann) (#eq? @ann "Mock")) @foul
(annotation (constructor_invocation (user_type (identifier) @ann)) (#eq? @ann "Mock")) @foul
(annotation (user_type (user_type) (identifier) @ann) (#eq? @ann "Mock")) @foul
(annotation (constructor_invocation (user_type (user_type) (identifier) @ann)) (#eq? @ann "Mock")) @foul
`

interface TreeRule {
  readonly query: string
  readonly rule: ScanRule
}

const SCRIPT_RULES: ReadonlyArray<TreeRule> = [
  { query: TS_SKIP, rule: 'skipped-test' },
  { query: TS_STUB, rule: 'stub' },
  { query: TS_SLEEP, rule: 'sleep' },
  { query: TS_RETRY, rule: 'retry' },
  { query: TS_IMPLEMENTATION_CHECK, rule: 'implementation-check' },
  { query: TS_TAUTOLOGY, rule: 'tautology' }
]

/** What the tree reads in each language. */
const TREE_RULES: Partial<Record<Language, ReadonlyArray<TreeRule>>> = {
  ts: SCRIPT_RULES,
  js: SCRIPT_RULES,
  go: [
    { query: GO_SKIP, rule: 'skipped-test' },
    { query: GO_SLEEP, rule: 'sleep' },
    { query: GO_RETRY, rule: 'retry' },
    { query: GO_STUB, rule: 'stub' }
  ],
  python: [
    { query: PY_SKIP, rule: 'skipped-test' },
    { query: PY_SLEEP, rule: 'sleep' },
    { query: PY_STUB, rule: 'stub' }
  ],
  java: [
    { query: JAVA_SKIP, rule: 'skipped-test' },
    { query: JAVA_SLEEP, rule: 'sleep' },
    { query: JAVA_STUB, rule: 'stub' }
  ],
  kotlin: [
    { query: KOTLIN_SKIP, rule: 'skipped-test' },
    { query: KOTLIN_SLEEP, rule: 'sleep' },
    { query: KOTLIN_STUB, rule: 'stub' }
  ]
}

const MESSAGE: Readonly<Record<ScanRule, string>> = {
  'skipped-test': 'test is skipped',
  stub: 'stub or mock found',
  sleep: 'sleep or wait found',
  retry: 'retry found',
  'implementation-check': 'asserts on the implementation',
  tautology: 'assertion that cannot fail'
}

const RULE_ORDER: Readonly<Record<ScanRule, number>> = {
  'skipped-test': 0,
  stub: 1,
  sleep: 2,
  retry: 3,
  'implementation-check': 4,
  tautology: 5
}

/** A stub, a sleep or an implementation check is excused by its marker's reason on the line above it, or on one of the lines it is written over. */
const excused = (lines: ReadonlyArray<string>, node: SyntaxNode, kind: Excusable): boolean => {
  const first = node.startPosition.row
  if (first > 0 && hasReason(lines[first - 1] ?? '', kind)) return true
  for (let i = first; i <= node.endPosition.row; i++) {
    const [, comment] = stripLineComment(lines[i] ?? '')
    if (comment !== undefined && hasReason(comment, kind)) return true
  }
  return false
}

/** `expect(true)` with a matcher after it asserts something; alone, it cannot fail. */
const followedByMatcher = (node: SyntaxNode): boolean => {
  const parent = node.parent
  const object = parent?.type === 'member_expression' ? parent.childForFieldName('object') : null
  return object !== null && object.id === node.id
}

// ---------------------------------------------------------------------------
// Core scan function
// ---------------------------------------------------------------------------

/**
 * Scans a file for the six fouls. Pure: no I/O.
 *
 * Every foul is read from the syntax tree, so each holds however it is
 * written and wherever a comment, a string or a regular expression holds the
 * same words (F6). The reach: skipped-test, sleep and stub in every
 * language krudo reads; retry in TypeScript, JavaScript and Go;
 * implementation-check and tautology in TypeScript and JavaScript only.
 * A stub, a sleep or an implementation check has its reason on a
 * comment: krudo-stub, krudo-wait or krudo-impl. The line patterns are the
 * floor under the tree in TypeScript and JavaScript: a file that does not
 * parse is read by both (decision 81).
 */
export const scan = (file: string, text: string): ReadonlyArray<Finding> => {
  const language = languageOf(file)
  if (language === undefined) return []
  const lines = text.split('\n')
  const found = new Map<string, Finding>()

  const add = (rule: ScanRule, line: number): void => {
    const key = `${rule}\n${line}`
    if (found.has(key)) return
    found.set(key, { rule, file, line, message: `${lines[line - 1]?.trim() ?? ''} — ${MESSAGE[rule]}` })
  }

  // The tree.
  const tree = parseTree(text, file)!
  for (const { query, rule } of TREE_RULES[language] ?? []) {
    for (const match of queryTree(tree, query)) {
      const node = match.captures.find((capture) => capture.name === 'foul')!.node
      if (rule === 'stub' && excused(lines, node, 'stub')) continue
      if (rule === 'sleep' && excused(lines, node, 'sleep')) continue
      if (rule === 'implementation-check' && excused(lines, node, 'implementation-check')) continue
      if (rule === 'tautology' && followedByMatcher(node)) continue
      add(rule, node.startPosition.row + 1)
    }
  }

  // The line patterns: only under a parse error.
  if (tree.parseError) {
    for (let i = 0; SCRIPTS.includes(language) && i < lines.length; i++) {
      const rawLine = lines[i]!
      const lineNum = i + 1
      const [code] = stripLineComment(rawLine)
      const hit = (patterns: ReadonlyArray<RegExp>): boolean => patterns.some((pattern) => pattern.test(code))

      if (hit(SKIP_PATTERNS)) add('skipped-test', lineNum)
      if (hit(STUB_PATTERNS) && !isJustified(lines, i, 'stub')) add('stub', lineNum)
      if (hit(SLEEP_PATTERNS) && !isJustified(lines, i, 'sleep')) add('sleep', lineNum)
      if (hit(RETRY_PATTERNS)) add('retry', lineNum)
      if (hit(IMPL_PATTERNS) && !isJustified(lines, i, 'implementation-check')) add('implementation-check', lineNum)
      if (hit(TAUTOLOGY_PATTERNS)) add('tautology', lineNum)
    }
  }

  return [...found.values()].sort((a, b) => a.line - b.line || RULE_ORDER[a.rule] - RULE_ORDER[b.rule])
}

// ---------------------------------------------------------------------------
// observe-asserts-nothing: whether an observe checks anything
// ---------------------------------------------------------------------------

/** What counts as checking something: a call on `assert`, a vitest matcher, or `expect` itself. */
const OBSERVE_ASSERTS = `
(call_expression
  function: (member_expression object: (identifier) @obj)
  (#eq? @obj "assert")) @asserts
(call_expression
  function: (member_expression property: (property_identifier) @via)
  (#match? @via "^to[A-Z]")) @asserts
(call_expression function: (identifier) @fn (arguments) (#match? @fn "^(expect|assert)$")) @asserts
`

/** The floor under the tree: the words the line pattern always accepted. */
const ASSERTION_PATTERN =
  /\b(assert\.\w+|expect\(|\.toEqual|\.toMatch|\.toContain|\.toBe|\.toHaveLength|\.toDeepEqual)\b/

/**
 * Whether an observe checks something. The observe is an expression, usually
 * an arrow function that yields assertions; it is read as a tree inside an
 * async generator, so `yield*` and `await` parse as they do in a claim. A
 * call on `assert`, a matcher called on anything (`toBe`, `toEqual`,
 * `toHaveBeenCalledWith`…) or `expect(…)` counts; the words alone, in a
 * string or a comment, do not. An observe the grammar cannot read falls back
 * to the line pattern, so nothing that was a check stops being one.
 */
export const assertsSomething = (observe: string): boolean => {
  const parsed = parseTree(`async function* __krudo_observe() {\n${observe}\n}`, 'observe.ts')
  if (parsed === undefined) return ASSERTION_PATTERN.test(observe)
  const asserted = queryTree(parsed, OBSERVE_ASSERTS).length > 0
  // Under a parse error both readers count, as they do for the six fouls; a tree that parses decides alone.
  return parsed.parseError ? asserted || ASSERTION_PATTERN.test(observe) : asserted
}

// ---------------------------------------------------------------------------
// testingLayerFiles
// ---------------------------------------------------------------------------

/** The extensions of the files the testing layer collects: the languages krudo reads fouls of, `.d.ts` aside. */
const SOURCE_EXTENSIONS: ReadonlyArray<string> = ['.ts', '.mts', '.cts', '.go', '.py', '.java', '.kt', '.kts']

const isSourceFile = (name: string): boolean =>
  SOURCE_EXTENSIONS.some((extension) => name.endsWith(extension)) && !name.endsWith('.d.ts')

/** Recursively collect source files from a directory. */
const collectSource = (dir: string): Array<string> => {
  const results: Array<string> = []
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        results.push(...collectSource(path))
      } else if (entry.isFile() && isSourceFile(entry.name)) {
        results.push(path)
      }
    }
  } catch {
    // Directory not found or not readable.
  }
  return results
}

/**
 * Returns the files of the testing layer for a package.
 *
 * The testing layer is the claim files and the executors of `krudo/`, in the
 * languages krudo reads fouls of, plus `krudo/env.ts` — env is a TypeScript
 * convention. The application code (src/) is not part of the testing layer.
 */
export const testingLayerFiles = (pkgPath: string): ReadonlyArray<string> => {
  const files: Array<string> = []

  // Claim files — synchronous version of claimFiles.
  const krudoDir = join(pkgPath, 'krudo')
  try {
    for (const entry of readdirSync(krudoDir, { withFileTypes: true })) {
      if (entry.isFile() && isSourceFile(entry.name)) {
        files.push(join(krudoDir, entry.name))
      }
    }
  } catch {
    // krudo/ not found.
  }

  // Files under krudo/executors/.
  const executorsDir = join(krudoDir, 'executors')
  files.push(...collectSource(executorsDir))

  // Deduplicate, sort.
  return [...new Set(files)].sort()
}
