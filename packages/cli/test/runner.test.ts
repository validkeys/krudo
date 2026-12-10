import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Effect, Layer, Scope } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServiceBinding } from '@krudo/core'
import type { Index } from '../src/claims.js'
import type { ConfigResult } from '../src/run.js'
import { runWithConfig } from '../src/runner.js'
import type { Workspace } from '../src/workspace.js'

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'krudo-runner-')))
  dirs.push(dir)
  return dir
}

const emptyIndex = (root: string): Index => ({
  root,
  claims: [],
  features: [],
  errors: [],
  systems: [],
  domains: []
})

const emptyWorkspace = (root: string): Workspace => ({
  root,
  packages: []
})

// ---------------------------------------------------------------------------
// Slice 1: empty workspace resolves to 0
// ---------------------------------------------------------------------------

describe('runWithConfig', () => {
  it('resolves to 0 for an empty workspace', async () => {
    const root = scratch()
    const evidence = join(root, 'evidence')
    const result = await runWithConfig({
      workspace: emptyWorkspace(root),
      claimIndex: emptyIndex(root),
      configByPkg: new Map<string, ConfigResult>(),
      evidence
    })
    expect(result).toBe(0)
  })

  // ---------------------------------------------------------------------------
  // Slice 2: package with no config and no claims → returns 0 and writes nothing
  // ---------------------------------------------------------------------------

  it('returns 0 and writes nothing when a package has no config and no claims', async () => {
    const root = scratch()
    const pkgPath = join(root, 'pkg')
    const evidence = join(root, 'evidence')
    const workspace: Workspace = {
      root,
      packages: [{ name: 'pkg', path: pkgPath, dir: 'pkg' }]
    }
    const stderrLines: Array<string> = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      stderrLines.push(String(text))
      return true
    })
    try {
      const result = await runWithConfig({
        workspace,
        claimIndex: emptyIndex(root),
        configByPkg: new Map<string, ConfigResult>([[pkgPath, { absent: true }]]),
        evidence
      })
      expect(result).toBe(0)
      expect(stderrLines.join('')).not.toContain('no krudo.config.ts, skipped')
    } finally {
      spy.mockRestore()
    }
  })

  // ---------------------------------------------------------------------------
  // Slice 3: package with absent config but has matching claims → logs and continues
  // ---------------------------------------------------------------------------

  it('logs a skip message when a package has claims but no config', async () => {
    const root = scratch()
    const pkgPath = join(root, 'pkg')
    const evidence = join(root, 'evidence')
    const workspace: Workspace = {
      root,
      packages: [{ name: 'pkg', path: pkgPath, dir: 'pkg' }]
    }
    // A minimal claim that belongs to this package's dir.
    const claimIndex: Index = {
      ...emptyIndex(root),
      claims: [
        {
          id: 'search.i-can-search',
          name: 'I can search',
          feature: 'Search',
          domain: undefined,
          system: undefined,
          export: 'canSearch',
          file: 'pkg/krudo/claims.ts',
          package: 'pkg',
          dir: 'pkg',
          givens: [],
          registrationCount: 1,
          executors: ['api'],
          meta: {},
          context: undefined
        }
      ]
    }
    const stderrLines: Array<string> = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
      stderrLines.push(String(text))
      return true
    })
    try {
      const result = await runWithConfig({
        workspace,
        claimIndex,
        configByPkg: new Map<string, ConfigResult>([[pkgPath, { absent: true }]]),
        evidence
      })
      expect(result).toBe(0)
      expect(stderrLines.join('')).toContain('no krudo.config.ts, skipped')
    } finally {
      spy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// Service lifecycle — mock layers, empty workspace, all five behaviors
// ---------------------------------------------------------------------------

// A minimal service tag and value shape used in the lifecycle tests.
class TestService extends Context.Service<TestService, { readonly value: string }>()('test-service') {}

describe('service lifecycle in runWithConfig', () => {
  // Helper: run with an empty workspace (no packages) so the for loop is a no-op.
  // All we care about is what happens to services before/after the loop.
  const runEmpty = (
    root: string,
    serviceBindings: ReadonlyArray<ServiceBinding<any>>,
    stderrLines?: Array<string>
  ): Promise<number> => {
    const spy =
      stderrLines !== undefined
        ? vi.spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => {
            stderrLines.push(String(text))
            return true
          })
        : undefined
    const promise = runWithConfig({
      workspace: emptyWorkspace(root),
      claimIndex: emptyIndex(root),
      configByPkg: new Map(),
      evidence: join(root, 'evidence'),
      serviceBindings
    })
    if (spy) {
      return promise.finally(() => spy.mockRestore())
    }
    return promise
  }

  // -------------------------------------------------------------------------
  // Behavior 1: service starts before runners (acquire is called)
  // -------------------------------------------------------------------------

  it('acquires the service before the runner loop executes', async () => {
    const root = scratch()
    let acquired = false

    const binding: ServiceBinding<any> = {
      tag: TestService,
      layer: Layer.effect(
        TestService,
        Effect.sync(() => {
          acquired = true
          return { value: 'started' }
        })
      )
    }

    const stderrLines: Array<string> = []
    await runEmpty(root, [binding], stderrLines)

    expect(acquired).toBe(true)
  })

  // -------------------------------------------------------------------------
  // Behavior 2: env mappings are written to process.env before runners start
  // -------------------------------------------------------------------------

  it('writes env mappings to process.env before the runner loop', async () => {
    const root = scratch()
    const envKey = `KRUDO_TEST_${Date.now()}`

    const binding: ServiceBinding<any> = {
      tag: TestService,
      layer: Layer.succeed(TestService, { value: 'db-url' }),
      env: {
        [envKey]: (svc) => svc.value
      }
    }

    try {
      await runEmpty(root, [binding])
      expect(process.env[envKey]).toBe('db-url')
    } finally {
      delete process.env[envKey]
    }
  })

  // -------------------------------------------------------------------------
  // Behavior 3: warning emitted for a service with no env entries
  // -------------------------------------------------------------------------

  it('emits a startup warning for a service with no env mappings', async () => {
    const root = scratch()
    const stderrLines: Array<string> = []

    const binding: ServiceBinding<any> = {
      tag: TestService,
      layer: Layer.succeed(TestService, { value: 'x' })
      // no env
    }

    await runEmpty(root, [binding], stderrLines)

    expect(stderrLines.join('')).toContain("service 'test-service' started but has no env mappings")
  })

  // -------------------------------------------------------------------------
  // Behavior 4: service startup failure throws a named CliError
  // -------------------------------------------------------------------------

  it('throws a CliError naming the service when its layer fails to build', async () => {
    const root = scratch()

    const binding: ServiceBinding<any> = {
      tag: TestService,
      layer: Layer.effect(TestService, Effect.fail(new Error('connection refused'))) as unknown as Layer.Layer<
        TestService,
        any,
        never
      >
    }

    await expect(runEmpty(root, [binding])).rejects.toMatchObject({
      message: expect.stringContaining("service 'test-service' failed to start")
    })
    await expect(runEmpty(root, [binding])).rejects.toMatchObject({
      message: expect.stringContaining('connection refused')
    })
  })

  // -------------------------------------------------------------------------
  // Behavior 5: scope closes after all runners exit (finalizer runs)
  // -------------------------------------------------------------------------

  it('closes the scope (runs finalisers) after the runner loop completes', async () => {
    const root = scratch()
    let finalized = false

    const binding: ServiceBinding<any> = {
      tag: TestService,
      layer: Layer.effect(
        TestService,
        Effect.gen(function* () {
          const scope = yield* Effect.scope
          yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              finalized = true
            })
          )
          return { value: 'ok' }
        })
      )
    }

    await runEmpty(root, [binding])

    expect(finalized).toBe(true)
  })
})
