import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertsSomething, scan, testingLayerFiles } from '../src/scan.js'

const repo = join(import.meta.dirname, '../../..')
const exampleKrudo = join(repo, 'examples/cart/krudo')

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-scan-')))
  dirs.push(dir)
  return dir
}

describe('scan: skipped-test', () => {
  it('it.skip on line 3 gives one finding on line 3', () => {
    const text = `import { it } from 'vitest'\n// test\nit.skip('x', () => {})\n`
    const findings = scan('test.ts', text)
    const f = findings.filter((f) => f.rule === 'skipped-test')
    expect(f).toHaveLength(1)
    expect(f[0]!.line).toBe(3)
  })

  it('xtest and xit are reported as skipped-test', () => {
    const text = `xtest('x', () => {})\nxit('y', () => {})\n`
    const findings = scan('test.ts', text)
    const rules = findings.map((f) => f.rule)
    expect(rules.filter((r) => r === 'skipped-test')).toHaveLength(2)
  })
})

describe('scan: sleep', () => {
  it('Effect.sleep gives a sleep finding', () => {
    const text = `const x = Effect.sleep(100)\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'sleep')).toBe(true)
  })

  it('waitForTimeout gives a sleep finding', () => {
    const text = `await page.waitForTimeout(500)\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'sleep')).toBe(true)
  })
})

describe('scan: stub', () => {
  it('vi.mock gives a stub finding', () => {
    const text = `vi.mock('./module', () => ({}))\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'stub')).toBe(true)
  })

  it('a krudo-stub comment on the line above removes the finding', () => {
    const text = `// krudo-stub: this is a real reason\nvi.mock('./module', () => ({}))\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'stub')).toBe(false)
  })

  it('an empty reason does not suppress the finding', () => {
    const text = `// krudo-stub:\nvi.mock('./module', () => ({}))\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'stub')).toBe(true)
  })

  it('the same keyword inside a comment is not reported', () => {
    const text = `// vi.mock is not called here\nconst x = 1\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'stub')).toBe(false)
  })
})

describe('scan: retry', () => {
  it('Effect.retry gives a retry finding', () => {
    const text = `yield* Effect.retry(effect, { times: 3 })\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'retry')).toBe(true)
  })

  it('a retries count gives a retry finding', () => {
    const text = `const opts = { retries: 3 }\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'retry')).toBe(true)
  })
})

describe('scan: implementation-check', () => {
  it('SELECT inside a claim file gives implementation-check', () => {
    const text = `const q = 'SELECT * FROM items'\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'implementation-check')).toBe(true)
  })

  it('a mock assertion gives implementation-check', () => {
    const text = `expect(mock).toHaveBeenCalledWith(1)\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'implementation-check')).toBe(true)
  })

  it('a krudo-impl reason excuses SQL on the line above it or on the same line, and a mock assertion too; an empty one does not', () => {
    const sql = "const rows = db.query('SELECT * FROM users')"
    const above = scan('db.test.ts', `// krudo-impl: the database layer is what is under test\n${sql}\n`)
    expect(above).toEqual([])
    const same = scan('db.test.ts', `${sql} // krudo-impl: the query wrapper is what is under test\n`)
    expect(same).toEqual([])
    const assertion = scan(
      'db.test.ts',
      `// krudo-impl: the repository's query is the contract\nexpect(query).toHaveBeenCalledWith('SELECT 1')\n`
    )
    expect(assertion).toEqual([])
    const reasonless = scan('db.test.ts', `// krudo-impl:\n${sql}\n`)
    expect(reasonless.map((f) => [f.rule, f.line])).toEqual([['implementation-check', 2]])
  })
})

describe('scan: tautology', () => {
  it('assert.equal(total, total) gives tautology', () => {
    const text = `assert.equal(total, total)\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'tautology')).toBe(true)
  })

  it('expect(true) gives tautology', () => {
    const text = `expect(true)\n`
    const findings = scan('test.ts', text)
    expect(findings.some((f) => f.rule === 'tautology')).toBe(true)
  })
})

describe('scan: the example cart krudo', () => {
  it('every file of examples/cart/krudo gives no finding', () => {
    const files = testingLayerFiles(join(repo, 'examples/cart'))
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      const findings = scan(file, text)
      if (findings.length > 0) {
        // Show which file has findings for debugging.
        console.log('findings in', file, findings)
      }
      expect(findings, file).toHaveLength(0)
    }
  })
})

describe('testingLayerFiles', () => {
  it('returns the three requirement files, the feature file, env.ts and the three executors, and no src file', () => {
    const files = testingLayerFiles(join(repo, 'examples/cart'))
    // Check that all files are under examples/cart/krudo.
    for (const file of files) {
      expect(file).toContain(exampleKrudo)
    }
    // Should include the three requirement files.
    expect(files.some((f) => f.includes('CART-R.add-to-cart.ts'))).toBe(true)
    expect(files.some((f) => f.includes('CART-R.cannot-add-out-of-stock.ts'))).toBe(true)
    expect(files.some((f) => f.includes('CART-R.must-be-signed-in.ts'))).toBe(true)
    // Should include the feature file.
    expect(files.some((f) => f.includes('CART-F.shopping-cart.feature.ts'))).toBe(true)
    // Should include env.ts.
    expect(files.some((f) => f.endsWith('krudo/env.ts'))).toBe(true)
    // Should include the executors.
    expect(files.some((f) => f.includes('executors/'))).toBe(true)
    // Must NOT include any file under src.
    expect(files.every((f) => !f.includes('/src/'))).toBe(true)
  })

  it('collects the languages that gain fouls under krudo/ as well', () => {
    const dir = scratch()
    mkdirSync(join(dir, 'krudo', 'executors'), { recursive: true })
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'krudo', 'CART-R.example.ts'), '')
    writeFileSync(join(dir, 'krudo', 'env.ts'), '')
    writeFileSync(join(dir, 'krudo', 'executors', 'app.ts'), '')
    writeFileSync(join(dir, 'krudo', 'executors', 'checkout_test.go'), '')
    writeFileSync(join(dir, 'krudo', 'executors', 'helpers.py'), '')
    writeFileSync(join(dir, 'krudo', 'executors', 'GatewayTest.java'), '')
    writeFileSync(join(dir, 'krudo', 'executors', 'GatewayTest.kt'), '')
    writeFileSync(join(dir, 'src', 'checkout.go'), '')
    const files = testingLayerFiles(dir)
    // The TypeScript files are collected as today.
    expect(files.some((f) => f.endsWith('krudo/CART-R.example.ts'))).toBe(true)
    expect(files.some((f) => f.endsWith('krudo/env.ts'))).toBe(true)
    expect(files.some((f) => f.endsWith('krudo/executors/app.ts'))).toBe(true)
    // The languages that gain fouls are collected under krudo/ too.
    expect(files.some((f) => f.endsWith('krudo/executors/checkout_test.go'))).toBe(true)
    expect(files.some((f) => f.endsWith('krudo/executors/helpers.py'))).toBe(true)
    expect(files.some((f) => f.endsWith('krudo/executors/GatewayTest.java'))).toBe(true)
    expect(files.some((f) => f.endsWith('krudo/executors/GatewayTest.kt'))).toBe(true)
    // The application file outside krudo/ is never collected.
    expect(files.every((f) => !f.includes('/src/'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Fouls read as syntax trees (F6): the same foul however it is written
// ---------------------------------------------------------------------------

const linesOf = (file: string, text: string, rule: string): ReadonlyArray<number> =>
  scan(file, text)
    .filter((f) => f.rule === rule)
    .map((f) => f.line)

describe('scan reads the fouls as syntax trees (F6)', () => {
  it('a skipped test is caught however the call is split, chained or conditioned', () => {
    const text = [
      "import { it, expect } from 'vitest'",
      "// it.skip('commented', () => {})",
      "it.skip('a', () => {})",
      'it.',
      "  skip('b', () => {})",
      'test',
      "  .only('c', () => {})",
      "xit('d', () => {})",
      "xtest('e', () => {})",
      "it.skip.each([1])('f', (n) => {})",
      'test.only.each`table`("g", () => {})',
      "describe.skip('h', () => {})",
      "test('i', { skip: true }, () => {})",
      "it.skipIf(isWindows)('k', () => {})",
      "specify.skip('l', () => {})",
      "it('not skipped', () => {})",
      "it.each([1])('m', (n) => {})",
      "other.skip('n', () => {})",
      "const s = 'it.skip inside a string'",
      'const re = /it\\.skip\\b/',
      "test('p', () => { expect(1).toBe(1) })"
    ].join('\n')
    expect(linesOf('a.test.ts', text, 'skipped-test')).toEqual([3, 4, 6, 8, 9, 10, 11, 12, 13, 14, 15])
  })

  it('a stub is a call, never a word in a string, a comment, a regular expression or an import', () => {
    const text = [
      "import { vi } from 'vitest'",
      "vi.mock('./m', () => ({}))",
      'vi.',
      '  fn()',
      "vi.spyOn(o, 'm')",
      'jest.fn()',
      "jest.mock('x')",
      'o.stub()',
      'const s = sinon.stub()',
      "nock('http://x')",
      "// vi.mock('commented')",
      "const t = 'vi.fn in a string'",
      'const re = /\\bvi\\.mock\\b/',
      'const u = { vi: 1, mock: 2 }'
    ].join('\n')
    expect(linesOf('a.test.ts', text, 'stub')).toEqual([2, 3, 5, 6, 7, 8, 9, 10])
  })

  it('a krudo-stub reason excuses a stub written over several lines, on any of its lines or the line above', () => {
    const excused = [
      '// krudo-stub: the payment gateway is not in the test environment',
      'vi.',
      "  mock('./gateway')",
      '',
      'vi.fn() // krudo-stub: the clock is replaced',
      '',
      'sinon.stub() // krudo-stub: the clock is replaced'
    ].join('\n')
    expect(linesOf('a.test.ts', excused, 'stub')).toEqual([])
    const reasonless = ['// krudo-stub:', "vi.mock('./gateway')"].join('\n')
    expect(linesOf('a.test.ts', reasonless, 'stub')).toEqual([2])
  })

  it('a tautology is a value asserted on itself, or expect(true) with nothing after it', () => {
    const text = [
      'assert.equal(total, total)',
      'assert.equal(a, b)',
      'assert.strictEqual(x, x)',
      'assert.deepEqual(o, o)',
      'expect(true)',
      'expect(false)',
      'expect(true).toBe(true)',
      "const s = 'expect(true)'",
      'assert.equal(',
      '  same,',
      '  same',
      ')'
    ].join('\n')
    expect(linesOf('a.test.ts', text, 'tautology')).toEqual([1, 3, 4, 5, 6, 9])
  })

  it('a message names the line the foul starts on', () => {
    const [finding] = scan('a.test.ts', "it.\n  skip('b', () => {})\n")
    expect(finding).toMatchObject({
      rule: 'skipped-test',
      file: 'a.test.ts',
      line: 1,
      message: 'it. — test is skipped'
    })
  })

  it('Go: t.Skip and its forms, on a testing receiver only', () => {
    const text = [
      'package x',
      '',
      'func TestA(t *testing.T) {',
      '\tt.Skip("nope")',
      '\tt.',
      '\t\tSkipf("also %s", "x")',
      '\tt.SkipNow()',
      '\tt.Log("fine")',
      '\tother.Skip("not a test receiver")',
      '\t// t.Skip("commented")',
      '}'
    ].join('\n')
    expect(linesOf('a_test.go', text, 'skipped-test')).toEqual([4, 5, 7])
  })

  it('Go: time.Sleep and a retry-named helper give sleep and retry', () => {
    const text = [
      'package cart_test',
      '',
      'func TestCheckout(t *testing.T) {',
      '\ttime.Sleep(100 * time.Millisecond)',
      '\tretry.Do(func() error { return nil }, retry.Attempts(3))',
      '\tretry(func() error { return nil })',
      '\tt.Log("fine")',
      '\t// time.Sleep commented',
      '\tmsg := "retry.Do in a string"',
      '\tre := regexp.MustCompile("time.Sleep")',
      '}'
    ].join('\n')
    expect(linesOf('cart_test.go', text, 'sleep')).toEqual([4])
    expect(linesOf('cart_test.go', text, 'retry')).toEqual([5, 6])
  })

  it('Go: a stub boundary is httptest, gomock or a mock-named constructor', () => {
    const text = [
      'package cart_test',
      '',
      'func TestCheckout(t *testing.T) {',
      '\tsrv := httptest.NewServer(nil)',
      '\trec := httptest.NewRecorder()',
      '\tctrl := gomock.NewController(t)',
      '\tcart := mocks.NewCartMock(ctrl)',
      '\tt.Log("fine")',
      '\tsrv.Close()',
      '\t// httptest.NewRecorder commented',
      '\tmsg := "gomock.NewController in a string"',
      '}'
    ].join('\n')
    expect(linesOf('cart_test.go', text, 'stub')).toEqual([4, 5, 6, 7])
  })

  it('Python, Java and Kotlin: the decorator or annotation that stops a test', () => {
    const python = [
      'class T(unittest.TestCase):',
      '    @unittest.skip("why")',
      '    def test_a(self): ...',
      '    @pytest.mark.skip(reason="x")',
      '    def test_b(self): ...',
      '    @pytest.mark.xfail',
      '    def test_c(self): ...',
      '    def test_d(self): ...'
    ].join('\n')
    expect(linesOf('test_a.py', python, 'skipped-test')).toEqual([2, 4, 6])
    const java = [
      'class T {',
      '  @Test @Ignore("why") void a() {}',
      '  @Test @org.junit.Ignore void b() {}',
      '  @org.junit.jupiter.api.Disabled void c() {}',
      '  @Test void d() {}',
      '}'
    ].join('\n')
    expect(linesOf('ATest.java', java, 'skipped-test')).toEqual([2, 3, 4])
    const kotlin = [
      'class T {',
      '  @Test @Ignore("why") fun a() {}',
      '  @Test @org.junit.Ignore fun b() {}',
      '  @org.junit.jupiter.api.Disabled fun c() {}',
      '  @Test @Disabled fun d() {}',
      '  @Test fun e() {}',
      '}'
    ].join('\n')
    expect(linesOf('ATest.kt', kotlin, 'skipped-test')).toEqual([2, 3, 4, 5])
  })

  it('Java: Thread.sleep and a Mockito boundary give sleep and stub', () => {
    const text = [
      'class CartTest {',
      '  void testPay() throws Exception {',
      '    Thread.sleep(100);',
      '    sleep(50);',
      '    Mockito.mock(Cart.class);',
      '    when(gateway.pay()).thenReturn(ok);',
      '    verify(cart).charge(10);',
      '    cart.charge(10);',
      '    // Thread.sleep commented',
      '    String s = "Thread.sleep in a string";',
      '    Pattern p = Pattern.compile("Thread.sleep");',
      '  }',
      '',
      '  @Mock Gateway gateway;',
      '}'
    ].join('\n')
    expect(linesOf('CartTest.java', text, 'sleep')).toEqual([3, 4])
    expect(linesOf('CartTest.java', text, 'stub')).toEqual([5, 6, 7, 14])
  })

  it('Kotlin: Thread.sleep and mockk/Mockito give sleep and stub', () => {
    const text = [
      'class CartTest {',
      '  @Test fun testPay() {',
      '    Thread.sleep(100)',
      '    mockk<Gateway>()',
      '    every { gateway.pay() } returns ok',
      '    verify { cart.charge(10) }',
      '    cart.charge(10)',
      '    // Thread.sleep commented',
      '    val s = "Thread.sleep in a string"',
      '    val re = "Thread.sleep".toRegex()',
      '  }',
      '}'
    ].join('\n')
    expect(linesOf('CartTest.kt', text, 'sleep')).toEqual([3])
    expect(linesOf('CartTest.kt', text, 'stub')).toEqual([4, 5, 6])
  })

  it('Python: time.sleep and its forms give sleep', () => {
    const text = [
      'import time',
      '',
      'class T(unittest.TestCase):',
      '    def test_pay(self):',
      '        time.sleep(1)',
      '        asyncio.sleep(0.5)',
      '        page.wait_for_timeout(500)',
      '        sleep(1)',
      '        # time.sleep commented',
      '        msg = "time.sleep in a string"',
      '        pattern = re.compile(r"time\\.sleep")',
      ''
    ].join('\n')
    expect(linesOf('test_pay.py', text, 'sleep')).toEqual([5, 6, 7, 8])
  })

  it('Python: a stub is mock vocabulary or monkeypatch', () => {
    const text = [
      'from unittest import mock',
      '',
      'class T(unittest.TestCase):',
      '    def test_load(self, monkeypatch):',
      '        fake = mock.Mock()',
      '        flaky = mock.MagicMock()',
      '        loader = mock.patch("cart.load")',
      '        patched = monkeypatch.setattr(cart, "total", 10)',
      '        patch("cart.load")',
      '        setattr(cart, "total", 10)',
      ''
    ].join('\n')
    expect(linesOf('test_stub.py', text, 'stub')).toEqual([5, 6, 7, 8, 9])
  })

  it('a .tsx file is read as TypeScript with JSX', () => {
    expect(
      linesOf('a.test.tsx', "export const X = <T,>(a: T) => <div>{a}</div>\nit.skip('x', () => {})\n", 'skipped-test')
    ).toEqual([2])
  })

  it('implementation-check is read in TypeScript and JavaScript only', () => {
    expect(scan('x.go', 'q := "SELECT * FROM t"\n')).toEqual([])
    expect(scan('x_test.go', 't.Log("SELECT")\n')).toEqual([])
    expect(scan('x.py', 'q = "SELECT * FROM t"\n')).toEqual([])
    expect(scan('a.test.js', "const q = 'SELECT * FROM items'\n").map((f) => f.rule)).toEqual(['implementation-check'])
    expect(scan('a.test.ts', "const q = 'SELECT * FROM items'\n").map((f) => f.rule)).toEqual(['implementation-check'])
  })

  it('a file krudo does not read gives no finding', () => {
    expect(scan('a_spec.rb', "it.skip('x') { }\n")).toEqual([])
  })

  it('a file that does not parse is read by both readers', () => {
    const text = [
      "f<typeof import('./m')>(it.skip('in the error: only the line reader sees it'))",
      'it.',
      "  only('after the error: only the tree sees it', () => {})"
    ].join('\n')
    expect(linesOf('a.test.ts', text, 'skipped-test')).toEqual([1, 2])
  })

  it('the findings come in the order of the file, and of the rules on one line', () => {
    const text = ["it.skip('x', () => { vi.fn(); assert.equal(a, a) })", "it('y', () => { vi.fn() })"].join('\n')
    expect(scan('a.test.ts', text).map((f) => [f.line, f.rule])).toEqual([
      [1, 'skipped-test'],
      [1, 'stub'],
      [1, 'tautology'],
      [2, 'stub']
    ])
  })
})

// ---------------------------------------------------------------------------
// The last three line patterns as trees (decision 81): sleep, retry, implementation-check
// ---------------------------------------------------------------------------

describe('scan reads sleep, retry and implementation-check as syntax trees', () => {
  it('a krudo-impl reason excuses SQL in a template on the line above it or on any line it is written over', () => {
    const above = [
      '// krudo-impl: the report is what is under test',
      'const sql = `',
      '  SELECT',
      '  *',
      '  FROM users',
      '`'
    ].join('\n')
    expect(linesOf('a.test.ts', above, 'implementation-check')).toEqual([])
    const inside = [
      'const sql = `',
      '  SELECT',
      '  * // krudo-impl: the report is what is under test',
      '  FROM users',
      '`'
    ].join('\n')
    expect(linesOf('a.test.ts', inside, 'implementation-check')).toEqual([])
    const unjustified = ['const sql = `', '  SELECT', '  *', '  FROM users', '`'].join('\n')
    // Unjustified, the template is reported where it starts.
    expect(linesOf('a.test.ts', unjustified, 'implementation-check')).toEqual([1])
  })

  it('a sleep is a call on anything, however it is written; never a word in a comment, a string, a regular expression or a name', () => {
    const text = [
      'const a = Effect.sleep(100)',
      'await page.',
      '  waitForTimeout(500)',
      'setTimeout(() => {}, 10)',
      'window.setTimeout(go, 10)',
      "// Effect.sleep('commented')",
      "const s = 'Effect.sleep inside a string'",
      'const re = /\\bwaitForTimeout\\b/',
      'const timer = setTimeout'
    ].join('\n')
    expect(linesOf('a.test.ts', text, 'sleep')).toEqual([1, 2, 4, 5])
  })

  it('a krudo-wait reason excuses a sleep on the line above it, or on any line it is written over; an empty one does not', () => {
    const excused = [
      '// krudo-wait: the indexer needs a moment',
      'await page.',
      '  waitForTimeout(500)',
      '',
      'Effect.sleep(10) // krudo-wait: the clock is replaced'
    ].join('\n')
    expect(linesOf('a.test.ts', excused, 'sleep')).toEqual([])
    const reasonless = ['// krudo-wait:', 'Effect.sleep(10)'].join('\n')
    expect(linesOf('a.test.ts', reasonless, 'sleep')).toEqual([2])
  })

  it('a retry is Effect.retry written or called, a retry call on anything, a retries count, or a retry or retries key', () => {
    const text = [
      'yield* Effect.retry(effect, { times: 3 })',
      'const again = Effect.retry',
      'promise.',
      '  retry({ times: 2 })',
      'const opts = { retries: 3 }',
      'let retries = 2',
      'retries = 4',
      "const o = { 'retry': 'exponential' }",
      '// Effect.retry',
      "const s = 'retries: 3'",
      'function retry() {}'
    ].join('\n')
    expect(linesOf('a.test.ts', text, 'retry')).toEqual([1, 2, 3, 5, 6, 7, 8])
  })

  it('an implementation check is SQL words in a string or a template, or an assertion on a mock; not in a comment, a word or a name', () => {
    const text = [
      "const q = 'SELECT * FROM items'",
      'const r = `DELETE FROM ${table} WHERE id = $1`',
      'const u = "UPDATE t SET a = 1"',
      'expect(mock).toHaveBeenCalledWith(1)',
      'expect(mock).toHaveBeenCalledOnce()',
      "// 'INSERT INTO t' in a comment",
      "const s = 'the shopper selects an item'",
      'const word = SELECT'
    ].join('\n')
    expect(linesOf('a.test.ts', text, 'implementation-check')).toEqual([1, 2, 3, 4, 5])
  })

  it('under a parse error the lines excuse SQL with a krudo-impl reason, as the tree does', () => {
    const excused = scan(
      'a.test.ts',
      "f<typeof import('./m')>(0)\nconst q = 'SELECT 1' // krudo-impl: the database layer is what is under test\n"
    ).map((f) => f.rule)
    expect(excused).not.toContain('implementation-check')
    const foul = scan('a.test.ts', "f<typeof import('./m')>(0)\nconst q = 'SELECT 1'\n").map((f) => f.rule)
    expect(foul).toContain('implementation-check')
  })

  it('the line patterns stay as the floor under a parse error, for all six fouls', () => {
    const text = [
      "f<typeof import('./m')>(Effect.sleep(1))",
      'const opts = { retries: 3 }',
      "const q = 'SELECT 1'"
    ].join('\n')
    // An import type used as a type argument does not parse: the tree reads nothing whole, the lines are read.
    expect(scan('a.test.ts', text).map((f) => [f.line, f.rule])).toEqual([
      [1, 'sleep'],
      [2, 'retry'],
      [3, 'implementation-check']
    ])
  })

  it('an observe asserts when it calls an assertion, however it is written; one that checks nothing does not', () => {
    expect(assertsSomething('() => Effect.void')).toBe(false)
    expect(assertsSomething('(result) => result')).toBe(false)
    expect(assertsSomething('const { assert } = yield* App\nyield* assert.deepEqual(r, 1)')).toBe(true)
    expect(
      assertsSomething(
        '(result) =>\n  Effect.gen(function* () {\n    yield* assert.\n      deepEqual(result, { ok: true })\n  })'
      )
    ).toBe(true)
    expect(assertsSomething('(r) => {\n  expect(r).\n    toBe(2)\n}')).toBe(true)
    expect(assertsSomething("(r) => { const m = 'assert.deepEqual'; return m }")).toBe(false)
    // The floor: an observe the grammar cannot read is read by the line pattern.
    expect(assertsSomething("(r) => f<typeof import('./m')>(assert.deepEqual(r, 1))")).toBe(true)
    expect(assertsSomething("(r) => f<typeof import('./m')>(r)")).toBe(false)
  })
})
