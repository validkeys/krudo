import { execSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect as vitestExpect, it as vitestIt } from 'vitest'
import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { canonical, codeRoot } from '../src/gitrev.js'
import {
  claimBelongsToPackage,
  claimFiles,
  relativeTo,
  resolveWorkspace,
  resolveWorkspaceIfAny
} from '../src/workspace.js'

const fixtures = join(import.meta.dirname, 'fixtures')
const workspace = join(fixtures, 'workspace')
const shop = join(workspace, 'packages/shop')

it.effect('the root of a repository where nothing uses krudo is the repository itself, as the one unit', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: workspace })
    expect(w.root).toBe(workspace)
    expect(w.packages.map((p) => [p.name, p.dir])).toEqual([['fixture-workspace', '']])
  })
)

it.effect('started inside a package that does not use krudo, the repository is still the one unit', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: join(shop, 'features') })
    expect(w.root).toBe(workspace)
    expect(w.packages.map((p) => p.name)).toEqual(['fixture-workspace'])
  })
)

it.effect('an explicit root is the krudo root, whatever lies below it', () =>
  Effect.gen(function* () {
    const w = yield* resolveWorkspace({ start: shop, root: workspace })
    expect(w.root).toBe(workspace)
    expect(w.packages.map((p) => p.name)).toEqual(['fixture-workspace'])
  })
)

it.effect('a target that is not a package is refused', () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(resolveWorkspace({ start: workspace, target: 'nowhere' }))
    expect(error.message).toBe(`nowhere is not a package of ${workspace}`)
  })
)

it.effect('a root that is no workspace at all is marked, so a caller may take it as an answer', () =>
  Effect.gen(function* () {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-')))
    try {
      const error = yield* Effect.flip(resolveWorkspace({ start: outside }))
      expect(error.message).toBe(`${outside} is not inside a git repository and has no package.json`)
      // The refusal is marked, so a caller that has nothing to read takes it as an answer: found upward, or named as the root.
      expect(error.noWorkspace === true).toBe(true)
      expect(yield* resolveWorkspaceIfAny({ start: outside })).toBeUndefined()
      expect(yield* resolveWorkspaceIfAny({ start: outside, root: outside })).toBeUndefined()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
)

vitestIt.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a workspace whose packages cannot be listed fails, and is not read as the absence of a workspace',
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-ws-')))
    dirs.push(dir)
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'pkgs/*'\n")
    const locked = join(dir, 'pkgs', 'locked')
    mkdirSync(locked, { recursive: true })
    chmodSync(locked, 0o000)
    try {
      const failure = await Effect.runPromise(Effect.flip(resolveWorkspaceIfAny({ start: dir, root: dir })))
      expect(failure.message).toMatch(/EACCES|permission denied/)
    } finally {
      // The folder must be removable again when the scratch root is cleaned up.
      chmodSync(locked, 0o700)
    }
  }
)

it.effect('a directory with no package.json above it is refused', () =>
  Effect.gen(function* () {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-')))
    try {
      const error = yield* Effect.flip(resolveWorkspace({ start: outside }))
      expect(error.message).toBe(`${outside} is not inside a git repository and has no package.json`)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
)

it.effect('an explicit root is taken as given, even inside another workspace', () =>
  Effect.gen(function* () {
    const single = join(fixtures, 'single')
    const w = yield* resolveWorkspace({ start: join(single, 'features'), root: single })
    expect(w.root).toBe(single)
    expect(w.packages.map((p) => [p.name, p.dir])).toEqual([['single', '']])
  })
)

it.effect('a subdirectory of a git repository named as --root is refused, naming what is missing', () =>
  Effect.gen(function* () {
    const dir = gitScratch(['docs'])
    const error = yield* Effect.flip(resolveWorkspace({ start: dir, root: join(dir, 'docs') }))
    expect(error.message).toBe(
      `${join(dir, 'docs')} is inside a git repository but not its top; pass the repository root or a directory with a package.json`
    )
    expect(error.noWorkspace === true).toBe(true)
  })
)

it.effect('a git repository with no package.json above it resolves to the git top', () =>
  Effect.gen(function* () {
    const dir = gitScratch()
    const w = yield* resolveWorkspace({ start: dir })
    expect(w.root).toBe(dir)
    expect(w.packages.map((p) => [p.name, p.dir])).toEqual([[basename(dir), '']])
  })
)

it.effect('started in a subdirectory of a git repository with no package.json, the git top is still found', () =>
  Effect.gen(function* () {
    const dir = gitScratch(['docs'])
    const w = yield* resolveWorkspace({ start: join(dir, 'docs') })
    expect(w.root).toBe(dir)
  })
)

it.effect('a directory in no git repository and with no package.json is refused', () =>
  Effect.gen(function* () {
    const outside = scratch()
    const error = yield* Effect.flip(resolveWorkspace({ start: outside }))
    expect(error.message).toBe(`${outside} is not inside a git repository and has no package.json`)
  })
)

it.effect('a git that cannot be asked is a failure, not the absence of a workspace', () =>
  Effect.gen(function* () {
    // A git on PATH that runs and refuses for a reason that is not the absence
    // of a repository: the refusal must not read as "nothing to read".
    const bin = scratch()
    const git = join(bin, 'git')
    writeFileSync(git, '#!/bin/sh\necho "fatal: unsafe repository (//x) is owned by someone else" >&2\nexit 128\n')
    chmodSync(git, 0o755)
    const outside = scratch()
    const onPath = process.env.PATH
    process.env.PATH = `${bin}:${onPath ?? ''}`
    try {
      const failure = yield* Effect.flip(resolveWorkspaceIfAny({ start: outside }))
      expect(failure.message).toContain('git could not be asked')
      expect(failure.noWorkspace === true).toBe(false)
    } finally {
      process.env.PATH = onPath
    }
  })
)

it.effect('a git repository with no package.json, given as --root, resolves to itself', () =>
  Effect.gen(function* () {
    const dir = gitScratch()
    const w = yield* resolveWorkspace({ start: dir, root: dir })
    expect(w.root).toBe(dir)
    expect(w.packages.map((p) => [p.name, p.dir])).toEqual([[basename(dir), '']])
  })
)

it.effect(
  'a directory in no git repository, named as --root, is refused with a message that says what is missing',
  () =>
    Effect.gen(function* () {
      const outside = scratch()
      const error = yield* Effect.flip(resolveWorkspace({ start: outside, root: outside }))
      expect(error.message).toBe(
        `${outside} is not a git repository and has no package.json; pass the repository root or a directory with a package.json`
      )
      expect(error.noWorkspace === true).toBe(true)
    })
)

it.effect('feature files are found under a package, but not under fixtures', () =>
  Effect.gen(function* () {
    const files = yield* claimFiles(shop)
    expect(files.map((f) => relativeTo(workspace, f))).toEqual([
      'packages/shop/features/broken.feature.ts',
      'packages/shop/features/cart.feature.ts',
      'packages/shop/features/stock.feature.ts'
    ])
  })
)

it.effect('a relative --root resolves against the verb cwd: resolveWorkspace and codeRoot give the same root', () =>
  Effect.gen(function* () {
    // The root sits where only the verb cwd names it: ../real/pkg read from the
    // verb cwd lands there, read from process.cwd() it names nothing.
    const base = scratch()
    const cwd = join(base, 'deeper')
    mkdirSync(cwd, { recursive: true })
    write(join(base, 'real', 'pkg', 'package.json'), '{ "name": "@x/real", "type": "module" }\n')
    expect(existsSync(resolve(process.cwd(), '../real/pkg'))).toBe(false)
    const fromCode = canonical(codeRoot(cwd, '../real/pkg'))
    const w = yield* resolveWorkspace({ start: cwd, root: '../real/pkg' })
    expect(fromCode).toBe(w.root)
    expect(w.root).toBe(join(base, 'real', 'pkg'))
  })
)

it.effect(
  'a root through a symlink is the same root as the real path: resolveWorkspace and codeRoot give the same root',
  () =>
    Effect.gen(function* () {
      // The root sits behind a link: whatever door it is reached through, the
      // root is one folder, so both answers are the real path, as
      // resolveWorkspace already gives it.
      const base = scratch()
      const cwd = join(base, 'deeper')
      mkdirSync(cwd, { recursive: true })
      write(join(base, 'real', 'krudo.config.ts'), 'export {}\n')
      write(join(base, 'real', 'package.json'), '{ "name": "real", "type": "module" }\n')
      symlinkSync(join(base, 'real'), join(base, 'link'), 'dir')
      try {
        expect(codeRoot(cwd, join(base, 'link'))).toBe(join(base, 'real'))
        expect(codeRoot(cwd, join(base, 'real'))).toBe(join(base, 'real'))
        expect((yield* resolveWorkspace({ start: cwd, root: join(base, 'link') })).root).toBe(join(base, 'real'))
      } finally {
        // The link goes before the afterEach rmSync, so the scratch root is read
        // as files and folders, not through the link.
        rmSync(join(base, 'link'))
      }
    })
)

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-ws-')))
  dirs.push(dir)
  return dir
}

/** A scratch directory that is a git repository, with a subdirectory for each name given. */
const gitScratch = (paths: ReadonlyArray<string> = []): string => {
  const dir = scratch()
  execSync('git init', { cwd: dir, stdio: 'ignore' })
  for (const p of paths) mkdirSync(join(dir, p), { recursive: true })
  return dir
}

const write = (file: string, text: string): void => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
}

/** A repository with a workspace file and a package for each name given. Nothing in it uses krudo yet. */
const repository = (packages: ReadonlyArray<string> = []): string => {
  const root = scratch()
  write(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  write(join(root, 'package.json'), '{ "private": true, "name": "repo" }\n')
  for (const name of packages) write(join(root, 'packages', name, 'package.json'), `{ "name": "${name}" }\n`)
  return root
}

// What the rule says, in the words a refusal repeats.
const oneFolder = 'krudo keeps one folder, krudo/, at the root of the repository'

describe('the krudo root', () => {
  it.effect(
    'a fresh repository where nothing uses krudo is the krudo root, from its root and from inside a package',
    () =>
      Effect.gen(function* () {
        const root = repository(['a', 'b'])
        for (const start of [root, join(root, 'packages', 'a')]) {
          const w = yield* resolveWorkspace({ start })
          expect(w.root).toBe(root)
          expect(w.packages.map((p) => [p.name, p.dir])).toEqual([['repo', '']])
        }
      })
  )

  it.effect('a fresh single package with no workspace file is the krudo root', () =>
    Effect.gen(function* () {
      const root = scratch()
      write(join(root, 'package.json'), '{ "name": "app", "type": "module" }\n')
      write(join(root, 'src', '.gitkeep'), '')
      const w = yield* resolveWorkspace({ start: join(root, 'src') })
      expect(w.root).toBe(root)
      expect(w.packages.map((p) => [p.name, p.dir])).toEqual([['app', '']])
    })
  )

  it.effect('a krudo folder deeper down is found from inside it, whatever marks it', () =>
    Effect.gen(function* () {
      const root = repository(['config', 'rules', 'claim'])
      write(join(root, 'packages', 'config', 'krudo.config.ts'), 'export default {}\n')
      write(join(root, 'packages', 'rules', 'krudo', 'AGENTS.md'), '# How we test\n')
      write(join(root, 'packages', 'claim', 'krudo', 'cart.ts'), "import { requirement } from '@krudo/core'\n")
      for (const name of ['config', 'rules', 'claim']) {
        const pkg = join(root, 'packages', name)
        const w = yield* resolveWorkspace({ start: pkg })
        expect(w.root).toBe(pkg)
        expect(w.packages.map((p) => [p.name, p.dir])).toEqual([[name, '']])
      }
    })
  )

  it.effect('a compiled or JavaScript runner config marks a directory the same way', () =>
    Effect.gen(function* () {
      const root = repository(['built', 'script'])
      write(join(root, 'packages', 'built', 'dist', 'krudo.config.js'), 'export default {}\n')
      write(join(root, 'packages', 'script', 'krudo.config.js'), 'export default {}\n')
      for (const name of ['built', 'script']) {
        const pkg = join(root, 'packages', name)
        const w = yield* resolveWorkspace({ start: pkg })
        expect(w.root).toBe(pkg)
      }
    })
  )

  it.effect('from the top of a repository with exactly one package that uses krudo, that package is chosen', () =>
    Effect.gen(function* () {
      const root = repository(['shop', 'store', 'api'])
      write(join(root, 'packages', 'shop', 'krudo.config.ts'), 'export default {}\n')
      const w = yield* resolveWorkspace({ start: root })
      expect(w.root).toBe(join(root, 'packages', 'shop'))
      expect(w.packages.map((p) => [p.name, p.dir])).toEqual([['shop', '']])
    })
  )

  it.effect('with two packages that use krudo, the top is refused and both are named; inside one, it is found', () =>
    Effect.gen(function* () {
      const root = repository(['shop', 'store'])
      write(join(root, 'packages', 'shop', 'krudo.config.ts'), 'export default {}\n')
      write(join(root, 'packages', 'store', 'krudo', 'AGENTS.md'), '# How we test\n')
      const error = yield* Effect.flip(resolveWorkspace({ start: root }))
      expect(error.message).toBe(
        `several packages use krudo: packages/shop, packages/store. ${oneFolder}; run from inside one of them to work there`
      )
      const store = join(root, 'packages', 'store')
      const w = yield* resolveWorkspace({ start: store })
      expect(w.root).toBe(store)
    })
  )

  it.effect('a krudo folder that holds only evidence does not count', () =>
    Effect.gen(function* () {
      const root = repository([])
      write(join(root, 'krudo', 'evidence', 'latest.json'), '{ "records": [] }\n')
      const w = yield* resolveWorkspace({ start: root })
      expect(w.root).toBe(root)
    })
  )

  describe('examples', () => {
    /** A repository whose workspace also includes examples/*. Nothing in it uses krudo yet. */
    const repositoryWithExamples = (examples: ReadonlyArray<string> = []): string => {
      const root = scratch()
      write(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n  - examples/*\n')
      write(join(root, 'package.json'), '{ "private": true, "name": "repo" }\n')
      for (const name of examples) write(join(root, 'examples', name, 'package.json'), `{ "name": "${name}" }\n`)
      return root
    }

    it.effect('a folder directly under examples/ is its own krudo root, before it has krudo', () =>
      Effect.gen(function* () {
        const root = repositoryWithExamples(['cart'])
        const example = join(root, 'examples', 'cart')
        write(join(example, 'src', '.gitkeep'), '')
        for (const start of [example, join(example, 'src')]) {
          const w = yield* resolveWorkspace({ start })
          expect(w.root).toBe(example)
          expect(w.packages.map((p) => [p.name, p.dir])).toEqual([['cart', '']])
        }
        // From the top of the repository, nothing has changed yet.
        const top = yield* resolveWorkspace({ start: root })
        expect(top.root).toBe(root)
      })
    )

    it.effect('an example that uses krudo is found from inside it and from the top', () =>
      Effect.gen(function* () {
        const root = repositoryWithExamples(['cart', 'other'])
        write(join(root, 'examples', 'cart', 'krudo.config.ts'), 'export default {}\n')
        const example = join(root, 'examples', 'cart')
        const inside = yield* resolveWorkspace({ start: example })
        expect(inside.root).toBe(example)
        const top = yield* resolveWorkspace({ start: root })
        expect(top.root).toBe(example)
      })
    )

    it.effect('two examples that use krudo are refused from the top and named; inside one, it is found', () =>
      Effect.gen(function* () {
        const root = repositoryWithExamples(['cart', 'shop'])
        write(join(root, 'examples', 'cart', 'krudo.config.ts'), 'export default {}\n')
        write(join(root, 'examples', 'shop', 'krudo.config.ts'), 'export default {}\n')
        const error = yield* Effect.flip(resolveWorkspace({ start: root }))
        expect(error.message).toBe(
          `several packages use krudo: examples/cart, examples/shop. ${oneFolder}; run from inside one of them to work there`
        )
        const cart = join(root, 'examples', 'cart')
        const w = yield* resolveWorkspace({ start: cart })
        expect(w.root).toBe(cart)
      })
    )

    it.effect('a positional names a new example folder by path, before it has krudo', () =>
      Effect.gen(function* () {
        const root = repositoryWithExamples(['cart'])
        const w = yield* resolveWorkspace({ start: root, target: 'examples/cart' })
        expect(w.root).toBe(join(root, 'examples', 'cart'))
      })
    )
  })

  it.effect('stale evidence at the top does not hide the one package that uses krudo', () =>
    Effect.gen(function* () {
      const root = repository(['shop'])
      write(join(root, 'krudo', 'evidence', 'latest.json'), '{ "records": [] }\n')
      write(join(root, 'packages', 'shop', 'krudo.config.ts'), 'export default {}\n')
      const w = yield* resolveWorkspace({ start: root })
      expect(w.root).toBe(join(root, 'packages', 'shop'))
    })
  )

  it.effect('--root is the krudo root as given, and nothing else is searched', () =>
    Effect.gen(function* () {
      const root = repository(['shop'])
      write(join(root, 'packages', 'shop', 'krudo.config.ts'), 'export default {}\n')
      const w = yield* resolveWorkspace({ start: join(root, 'packages', 'shop'), root })
      expect(w.root).toBe(root)
      expect(w.packages.map((p) => p.name)).toEqual(['repo'])
    })
  )

  it.effect('a positional names the krudo root by package name or by path, from anywhere in the repository', () =>
    Effect.gen(function* () {
      const root = repository(['shop', 'store'])
      const shop = join(root, 'packages', 'shop')
      write(join(shop, 'krudo.config.ts'), 'export default {}\n')
      write(join(shop, 'src', '.gitkeep'), '')
      const byName = yield* resolveWorkspace({ start: root, target: 'shop' })
      const byPath = yield* resolveWorkspace({ start: root, target: 'packages/shop' })
      const byPathInside = yield* resolveWorkspace({ start: root, target: 'packages/shop/src' })
      const byAbsolutePath = yield* resolveWorkspace({ start: join(root, 'packages', 'store'), target: shop })
      expect([byName.root, byPath.root, byPathInside.root, byAbsolutePath.root]).toEqual([shop, shop, shop, shop])
      expect(byName.packages.map((p) => p.name)).toEqual(['shop'])
    })
  )

  it.effect('a positional that is the repository root itself is accepted', () =>
    Effect.gen(function* () {
      const root = repository(['a'])
      const here = yield* resolveWorkspace({ start: root, target: '.' })
      const fromInside = yield* resolveWorkspace({ start: join(root, 'packages', 'a'), target: '../..' })
      expect([here.root, fromInside.root]).toEqual([root, root])
    })
  )

  it.effect('a positional that does not use krudo is refused, naming it and the rule', () =>
    Effect.gen(function* () {
      const root = repository(['shop', 'store'])
      write(join(root, 'packages', 'shop', 'krudo.config.ts'), 'export default {}\n')
      const rule = `${oneFolder}: run from inside it, or name a directory that has krudo.config.ts or a krudo/ folder`
      const byName = yield* Effect.flip(resolveWorkspace({ start: root, target: 'store' }))
      const byPath = yield* Effect.flip(resolveWorkspace({ start: root, target: 'packages/store' }))
      const withRoot = yield* Effect.flip(resolveWorkspace({ start: root, root, target: 'store' }))
      expect(byName.message).toBe(`store does not use krudo. ${rule}`)
      expect(byPath.message).toBe(`packages/store does not use krudo. ${rule}`)
      expect(withRoot.message).toBe(`store does not use krudo. ${rule}`)
    })
  )
})

describe('claimBelongsToPackage', () => {
  const pkg = { name: 'cart', path: '/root/packages/cart', dir: 'packages/cart' }

  vitestIt('matches when claimDir equals the package dir relative to workspace root', () => {
    vitestExpect(claimBelongsToPackage('packages/cart', pkg, '/root')).toBe(true)
  })

  vitestIt('matches when claimDir is empty (root / single-package workspace)', () => {
    vitestExpect(claimBelongsToPackage('', pkg, '/root')).toBe(true)
  })

  vitestIt('does not match a different package dir', () => {
    vitestExpect(claimBelongsToPackage('packages/other', pkg, '/root')).toBe(false)
  })
})

describe('claimFiles: inclusion and exclusion rules', () => {
  it.effect('a .ts file that imports requirement from @krudo/core is included', () =>
    Effect.gen(function* () {
      const pkg = scratch()
      write(join(pkg, 'package.json'), '{ "name": "pkg" }\n')
      write(join(pkg, 'src', 'claims', 'checkout.ts'), "import { requirement } from '@krudo/core'\n")
      const files = yield* claimFiles(pkg)
      expect(files.map((f) => relativeTo(pkg, f))).toEqual(['src/claims/checkout.ts'])
    })
  )

  it.effect('a .ts file that imports only slug from @krudo/core is not included', () =>
    Effect.gen(function* () {
      const pkg = scratch()
      write(join(pkg, 'package.json'), '{ "name": "pkg" }\n')
      write(join(pkg, 'scripts', 'report.ts'), "import { slug } from '@krudo/core'\n")
      const files = yield* claimFiles(pkg)
      expect(files).toEqual([])
    })
  )

  it.effect('*.test.ts and *.spec.ts files are not included even if they import from @krudo/core', () =>
    Effect.gen(function* () {
      const pkg = scratch()
      write(join(pkg, 'package.json'), '{ "name": "pkg" }\n')
      // Both files import a node constructor, but are test files and must be excluded.
      write(join(pkg, 'krudo', 'a.test.ts'), "import { requirement } from '@krudo/core'\n")
      write(join(pkg, 'krudo', 'b.spec.ts'), "import { feature } from '@krudo/core'\n")
      const files = yield* claimFiles(pkg)
      expect(files).toEqual([])
    })
  )
})
