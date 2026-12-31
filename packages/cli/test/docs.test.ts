import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { commands } from '../src/index.js'
import { claims } from '../src/claims.js'
import { codes } from '../src/codes.js'
import { lint } from '../src/lint.js'
import { run } from '../src/run.js'
import { guard } from '../src/guard.js'
import { skillLint, skillList, skillShow } from '../src/skill.js'
import { skills } from '../src/skills.js'
import { evidenceImports } from '../src/evidenceimports.js'
import { evidenceCallers, evidenceImplementations, evidenceSearch } from '../src/evidencesource.js'
import { recallSearch } from '../src/recall.js'
import { init } from '../src/init.js'
import { ruleLint } from '../src/rulelint.js'
import { designAgree, designImport, designLint, designList, designOpen, designReview } from '../src/design.js'
import {
  changeAgree,
  changeAsk,
  changeLint,
  changeList,
  changeOpen,
  changeReject,
  changeReview
} from '../src/change.js'
import { skillSlots } from '../src/skillfiles.js'

const repo = join(import.meta.dirname, '../../..')
const cart = join(repo, 'examples/cart')
const read = (file: string): string => readFileSync(join(repo, file), 'utf8')
const withPnpm = spawnSync('pnpm', ['--version'], { encoding: 'utf8' }).status === 0
const browserIt = withPnpm && existsSync(join(cart, 'node_modules/@playwright/test')) ? it : it.skip

describe('the docs against what the code does', () => {
  it('every command has a row in the table of the CLI README', () => {
    // Table rows now have multi-word names like "brief list", "claim lint",
    // and hyphenated ones like "brief from-code"
    const table = [...read('packages/cli/README.md').matchAll(/^\| `([\w -]+)` +\|/gm)].map((match) => match[1]?.trim())
    expect(table).toEqual(commands.map((command) => command.name))
  })

  it('every command is named in the README and in AGENTS.md', () => {
    for (const file of ['README.md', 'AGENTS.md']) {
      for (const command of commands) {
        expect(read(file), `${file}: ${command.name}`).toContain(`krudo ${command.name}`)
      }
    }
  })

  it('the kernel file list in the docs names every file of packages/core/src', () => {
    const kernel = readdirSync(join(repo, 'packages/core/src')).filter(
      (file) => file.endsWith('.ts') && file !== 'index.ts'
    )
    expect(kernel.length).toBeGreaterThan(5)
    for (const doc of ['AGENTS.md', 'CONTRIBUTING.md']) {
      for (const file of kernel) expect(read(doc), `${doc}: ${file}`).toContain(file)
    }
  })

  it('the layout table of the example README lists files that exist', () => {
    const paths = [...read('examples/cart/README.md').matchAll(/^\| `([^`]+)` +\|/gm)].map((match) => match[1]!)
    expect(paths.length).toBeGreaterThan(5)
    for (const path of paths) expect(existsSync(join(repo, 'examples/cart', path)), path).toBe(true)
  })

  it('the CLI README says how claims are found', () => {
    const section = read('packages/cli/README.md').split('## What a claim is')[1]!
    expect(section).toContain('@krudo/core')
  })

  it('the --file example in the help of run names a file of the example', () => {
    const examples = [...run.help.matchAll(/--file (\S+)/g)].map((match) => match[1]!)
    expect(examples.length).toBeGreaterThan(0)
    for (const example of examples) expect(existsSync(join(cart, example)), example).toBe(true)
  })

  browserIt(
    "the example's test:browser script has tests to run",
    () => {
      const { scripts } = JSON.parse(read('examples/cart/package.json')) as { scripts: Record<string, string> }
      const script = scripts['test:browser']
      if (script === undefined) return
      if (script.includes('krudo run')) {
        // krudo run --runner playwright passes when krudo.config.ts has a playwright binding
        expect(existsSync(join(cart, 'krudo.config.ts'))).toBe(true)
        const config = readFileSync(join(cart, 'krudo.config.ts'), 'utf8')
        expect(config).toContain('playwright')
        return
      }
      // A script that runs playwright test keeps the --list check.
      const listing = spawnSync('pnpm', ['exec', 'playwright', 'test', '--list'], { cwd: cart, encoding: 'utf8' })
      expect(listing.stdout).toMatch(/Total: [1-9]\d* tests?/)
    },
    60_000
  )
})

describe('the help texts say what krudo does (Doc1 to Doc4, O2, O4)', () => {
  it('every path under examples/ in a help text names a file of the example', () => {
    const helpTexts = commands.map((cmd) => cmd.help)
    for (const text of helpTexts) {
      const paths = [...text.matchAll(/examples\/cart\/[^\s'"]+/g)].map((m) => m[0]!)
      for (const p of paths) {
        const abs = join(repo, p)
        expect(existsSync(abs), `${p} not found`).toBe(true)
      }
    }
  })

  it('the help of claims and of lint say how claims are found', () => {
    expect(claims.help).toContain('@krudo/core')
    expect(lint.help).toContain('@krudo/core')
  })

  it('the help of codes lists the code of a parent as a source of a namespace', () => {
    expect(codes.help).toMatch(/^\s+4\./m)
  })

  it('the help of run says that a filtered run replaces the evidence', () => {
    // Doc3: the fix added language about the evidence being replaced.
    expect(run.help).toContain('replaces')
  })

  it('the exit codes of run do not promise the exit code of the test command', () => {
    expect(run.help).not.toContain("the test command's")
  })

  it("every command's help that names a root or a package says the path is relative to the current directory", () => {
    for (const cmd of commands) {
      // A command that takes no path at all (up, config) has nothing to say about one.
      const takesPath = cmd.help.includes('--root') || /(^|\n)\s*package\b/m.test(cmd.help)
      if (!takesPath) continue
      expect(cmd.help, cmd.name).toMatch(/relative to the current/i)
    }
  })
})

// ---------------------------------------------------------------------------
// The skills primitive (S1–S10): documented where it ships
// ---------------------------------------------------------------------------

describe('the skills are documented where they ship', () => {
  it('the CLI README has a krudo skill section that names the roots in precedence order, the slots, and the doors', () => {
    const section = read('packages/cli/README.md').split('## krudo skill')[1]!
    let at = -1
    for (const root of ['krudo/skills', '.agents/skills', '.claude/skills', 'built-in', '~/.config/krudo/skills']) {
      const found = section.indexOf(root)
      expect(found, `${root} after the root before it`).toBeGreaterThan(at)
      at = found
    }
    for (const slot of skillSlots) expect(section, slot).toContain(slot)
    for (const words of ['KRUDO_SKILLS_HOME', 'prompts/get', 'krudo_skill_show', 'krudo setup init', 'frontmatter']) {
      expect(section, words).toContain(words)
    }
  })

  it('the MCP README names the skill tools and the prompt per skill', () => {
    const readme = read('packages/mcp/README.md')
    for (const name of ['krudo_skill_list', 'krudo_skill_show', 'krudo_skill_lint', 'krudo_rule_lint']) {
      expect(readme, name).toContain(name)
    }
    expect(readme).toContain('prompts/get')
  })

  it('the help of every skill verb says where the four roots are and how to move the user root', () => {
    for (const cmd of [skillList, skillShow, skillLint]) {
      for (const root of ['krudo/skills', '.agents/skills', '.claude/skills', '~/.config/krudo/skills']) {
        expect(cmd.help, `${cmd.name}: ${root}`).toContain(root)
      }
      expect(cmd.help, cmd.name).toContain('KRUDO_SKILLS_HOME')
    }
    expect(skillList.help).toContain('krudo skill show <name>')
  })
})

// ---------------------------------------------------------------------------
// Every v1 language, the fouls as trees, and krudo evidence imports
// ---------------------------------------------------------------------------

const EVERY_LANGUAGE = ['Go', 'TypeScript', 'JavaScript', 'Python', 'Java', 'Kotlin']

describe('every v1 language and krudo evidence imports are documented where they ship', () => {
  it("the CLI README's krudo rule lint section names every language, what its resolver places, the parse-error rule and designs.languages", () => {
    const section = read('packages/cli/README.md').split('## krudo rule lint')[1]!.split('\n## ')[0]!
    for (const word of [
      ...EVERY_LANGUAGE,
      'designs.languages',
      'krudo.config.ts',
      'parse error',
      'a tsconfig path alias',
      'the file a target names',
      'test file',
      'krudo_rule_lint'
    ]) {
      expect(section, word).toContain(word)
    }
    expect(section).toContain('krudo rule lint')
  })

  it('the CLI README has a krudo evidence section that says what the verb answers and what it costs', () => {
    const section = read('packages/cli/README.md').split('## krudo evidence')[1]!.split('\n## ')[0]!
    for (const word of [
      'krudo evidence imports',
      'krudo_evidence_imports',
      'unverified',
      'coverage',
      'sources',
      'Exit codes',
      'No model'
    ]) {
      expect(section, word).toContain(word)
    }
  })

  it('the MCP README and the core README name the new surface', () => {
    expect(read('packages/mcp/README.md')).toContain('krudo_evidence_imports')
    expect(read('packages/core/README.md')).toContain('designs.languages')
  })

  it('the help of krudo rule lint and of krudo evidence imports names every language krudo reads', () => {
    for (const command of [ruleLint, evidenceImports]) {
      for (const word of EVERY_LANGUAGE) expect(command.help, `${command.name}: ${word}`).toContain(word)
    }
    expect(ruleLint.help).toContain('designs.languages')
    expect(ruleLint.help).toContain('parse error')
  })

  it('the help of krudo claim guard says its fouls are read from the syntax tree', () => {
    expect(guard.help).toContain('syntax tree')
    expect(guard.help).toContain('t.Skip')
    expect(guard.help).toContain('test.only')
  })

  it('the krudo-rule-lint skill says the lint reads every language, and no longer waits for an extractor', () => {
    const text = skills.find((shipped) => shipped.name === 'krudo-rule-lint')!.text
    for (const word of EVERY_LANGUAGE) expect(text, word).toContain(word)
    expect(text).not.toContain('until a resolver or extractor for its language lands')
  })

  it('CONTRIBUTING names where the fouls and the evidence imports verb live', () => {
    const contributing = read('CONTRIBUTING.md')
    expect(contributing).toContain('evidenceimports.ts')
    expect(contributing).toContain('syntax tree')
  })
})

// ---------------------------------------------------------------------------
// Facts and memory: the sources, the three evidence verbs and recall search
// ---------------------------------------------------------------------------

describe('the sources, the evidence verbs and recall search are documented where they ship', () => {
  it("the CLI README's krudo evidence section names the sources, how each is given, precedence, freshness and the doors", () => {
    const section = read('packages/cli/README.md').split('## krudo evidence')[1]!.split('\n## ')[0]!
    for (const word of [
      'krudo evidence callers',
      'krudo evidence implementations',
      'krudo evidence search',
      'krudo_evidence_callers',
      'krudo_evidence_implementations',
      'krudo_evidence_search',
      'designs.sources',
      'agentLsp',
      'codebaseMemory',
      'command',
      'url',
      'language server',
      'disagreements',
      'stale',
      '--rev',
      'coverage',
      'sources',
      'No model',
      'Exit codes'
    ]) {
      expect(section, word).toContain(word)
    }
  })

  it("the CLI README's krudo recall section names the four kinds, the memory file read as a file, the tag and the door", () => {
    const section = read('packages/cli/README.md').split('## krudo recall')[1]!.split('\n## ')[0]!
    for (const word of [
      'krudo recall search',
      'krudo_recall_search',
      'decision',
      'finding',
      'report-card',
      'lesson',
      'krudo/briefs',
      'memory.jsonl',
      '--tag',
      'coverage',
      'sources',
      'no model',
      'Exit codes'
    ]) {
      expect(section, word).toContain(word)
    }
    expect(section).toContain('reads **as a file**')
  })

  it('the MCP README and the core README name the new surface', () => {
    const mcp = read('packages/mcp/README.md')
    for (const name of [
      'krudo_evidence_callers',
      'krudo_evidence_implementations',
      'krudo_evidence_search',
      'krudo_recall_search',
      'designs.sources'
    ]) {
      expect(mcp, name).toContain(name)
    }
    expect(read('packages/core/README.md')).toContain('designs.sources')
  })

  it('the help of every new verb names the sources or the memory, and says no model is called', () => {
    for (const command of [evidenceCallers, evidenceImplementations, evidenceSearch]) {
      for (const word of ['designs.sources', 'agentLsp', 'codebaseMemory', 'No model', 'Exit codes']) {
        expect(command.help, `${command.name}: ${word}`).toContain(word)
      }
    }
    expect(evidenceCallers.help).toContain('--rev')
    expect(evidenceCallers.help).toContain('stale')
    for (const word of ['krudo/briefs', 'memory.jsonl', '--tag', 'No model', 'Exit codes']) {
      expect(recallSearch.help, word).toContain(word)
    }
    expect(recallSearch.help).not.toContain('--rev')
  })

  it('CONTRIBUTING names where the sources, the evidence verbs and the recall live', () => {
    const contributing = read('CONTRIBUTING.md')
    for (const file of [
      'sources.ts',
      'sourceadapters.ts',
      'evidencefacts.ts',
      'evidencesource.ts',
      'recallindex.ts',
      'recall.ts'
    ]) {
      expect(contributing, file).toContain(file)
    }
  })
})

// ---------------------------------------------------------------------------
// The two slice 1 defects: the folder scope and the baseline wording
// ---------------------------------------------------------------------------

describe('the folder scope and the baseline wording of krudo rule lint are documented where they ship', () => {
  const section = read('packages/cli/README.md').split('## krudo rule lint')[1]!.split('\n## ')[0]!

  it('the help and the README say a path is relative to the current directory and must be under the krudo root', () => {
    for (const text of [ruleLint.help, section]) {
      expect(text).toContain('relative to the current directory')
      expect(text).toContain('must be under the krudo root')
    }
  })

  it('the help and the README say how a baseline is chosen, each of the four ways, and what a range reads', () => {
    for (const text of [ruleLint.help, section]) {
      expect(text).toContain('(merge-base with main)')
      expect(text).toContain('(given with --baseline)')
      expect(text).toContain('(given with --diff)')
      expect(text).toContain('none — every violation is new')
      expect(text).toContain('--diff <a>..<b>')
      expect(text).toContain('working tree')
    }
    expect(section).toContain('`how`')
    expect(section).toContain('`krudo_rule_lint` takes `diff`')
  })
})

// ---------------------------------------------------------------------------
// The one-target form: a directory and what is under it (krudo#29)
// ---------------------------------------------------------------------------

describe('the one-target form of krudo rule lint is documented where it ships', () => {
  it('the CLI README states one target covers a directory and what is under it', () => {
    const section = read('packages/cli/README.md').split('## krudo rule lint')[1]!.split('\n## ')[0]!
    for (const word of [
      'internal/storage/**',
      'zero or more segments',
      'bb5123b',
      'no error',
      'kept as written',
      'github.com/x/mod/internal/storage'
    ]) {
      expect(section, word).toContain(word)
    }
    expect(section).not.toContain('Name both forms')
  })
})

// ---------------------------------------------------------------------------
// The design noun (D1–D8, P3, L1)
// ---------------------------------------------------------------------------

describe('the design noun is documented where it ships', () => {
  it("the CLI README's krudo feature section names the verbs, the gates, the files, the pass and the door", () => {
    const section = read('packages/cli/README.md').split('## krudo feature')[1]!.split('\n## ')[0]!
    for (const word of [
      'krudo feature plan',
      'krudo feature list',
      'krudo feature lint',
      'krudo feature agree',
      'krudo feature review',
      'krudo feature import',
      'touched-paths',
      'layers',
      'blast-radius',
      'interfaces',
      'unverified',
      'krudo/designs/',
      'decisions.jsonl',
      'findings.json',
      '--pass',
      'krudo_feature_agree',
      'OpenSpec',
      'Exit codes',
      'Only the user agrees'
    ]) {
      expect(section, word).toContain(word)
    }
  })

  it('the MCP README names the six design tools and the gate that elicits for each of them; AGENTS.md and CONTRIBUTING name where the design lives', () => {
    const mcp = read('packages/mcp/README.md')
    for (const name of [
      'krudo_feature_plan',
      'krudo_feature_list',
      'krudo_feature_lint',
      'krudo_feature_agree',
      'krudo_feature_review',
      'krudo_feature_import'
    ]) {
      expect(mcp, name).toContain(name)
    }
    for (const file of ['designstore.ts', 'designgates.ts', 'design.ts', 'planner.ts']) {
      expect(read('CONTRIBUTING.md'), file).toContain(file)
    }
    expect(read('AGENTS.md')).toContain('designgates.ts')
  })

  it('the help of every design verb says a path is relative to the current directory where it names --root', () => {
    for (const command of [designOpen, designList, designLint, designAgree, designReview, designImport]) {
      expect(command.help, command.name).toMatch(/relative to the current/i)
    }
    expect(designAgree.help).toContain('--pass <n>')
    expect(designAgree.help).toContain('--reason')
  })

  it('.gitignore keeps krudo/designs/ and krudo/changes/ out of the repository, like the briefs', () => {
    expect(read('.gitignore')).toContain('**/krudo/designs/')
    expect(read('.gitignore')).toContain('**/krudo/changes/')
    expect(init.help).toContain('**/krudo/changes/')
  })
})

// ---------------------------------------------------------------------------
// The change noun (C1–C13, P2, P3, L1, S8)
// ---------------------------------------------------------------------------

describe('the change noun is documented where it ships', () => {
  it("the CLI README's krudo change section names the verbs, the gates, the files, the target forms, the pass, the post and the doors", () => {
    const section = read('packages/cli/README.md').split('## krudo change')[1]!.split('\n## ')[0]!
    for (const word of [
      'krudo change open',
      'krudo change list',
      'krudo change lint',
      'krudo change review',
      'krudo change ask',
      'krudo change agree',
      'krudo change reject',
      '`rules`',
      '`guard`',
      '`scope`',
      '`contract`',
      '`claims`',
      'pr:<n>',
      'branch:<name>',
      '<a>..<b>',
      'unverified',
      'not-linked',
      'krudo/changes/',
      'target.json',
      'findings.json',
      'decisions.jsonl',
      'summary.md',
      '--pass',
      '--post',
      '--at',
      'krudo_change_agree',
      'krudo_change_reject',
      'gh pr review',
      'Exit codes',
      'Only the user decides'
    ]) {
      expect(section, word).toContain(word)
    }
  })

  it('the MCP README names the seven change tools and the gate that elicits for the decisions; AGENTS.md and CONTRIBUTING name where the change lives', () => {
    const mcp = read('packages/mcp/README.md')
    for (const name of [
      'krudo_change_open',
      'krudo_change_list',
      'krudo_change_lint',
      'krudo_change_review',
      'krudo_change_ask',
      'krudo_change_agree',
      'krudo_change_reject'
    ]) {
      expect(mcp, name).toContain(name)
    }
    for (const file of ['changestore.ts', 'changegates.ts', 'change.ts', 'github.ts']) {
      expect(read('CONTRIBUTING.md'), file).toContain(file)
    }
    for (const file of ['summarizer.ts', 'reviewer.ts', 'explainer.ts']) {
      expect(read('CONTRIBUTING.md'), file).toContain(file)
    }
    expect(read('AGENTS.md')).toContain('changegates.ts')
  })

  it('the help of every change verb says a path is relative to the current directory where it names --root, and says whether a model is called', () => {
    for (const command of [changeOpen, changeList, changeLint, changeReview, changeAsk, changeAgree, changeReject]) {
      expect(command.help, command.name).toMatch(/relative to the current/i)
    }
    for (const command of [changeOpen, changeList, changeLint, changeAgree, changeReject]) {
      expect(command.help, command.name).toContain('No model is called')
    }
    expect(changeOpen.help).toContain('pr:<n>')
    expect(changeOpen.help).toContain('branch:<name>')
    expect(changeOpen.help).toContain('<a>..<b>')
    expect(changeOpen.help).toContain('--design')
    expect(changeOpen.help).toContain('--brief')
    expect(changeAsk.help).toContain('--at <path>:<line>[-<line>]')
    expect(changeAgree.help).toContain('--pass <n>')
    expect(changeAgree.help).toContain('--post')
    expect(changeReject.help).toContain('--reason')
    expect(changeReject.help).toContain('--post')
    for (const command of [changeOpen, changeList, changeLint, changeReview, changeAsk, changeAgree, changeReject]) {
      expect(command.help, command.name).toContain('Exit codes')
    }
  })
})
