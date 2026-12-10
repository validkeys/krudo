import { Effect, Layer } from 'effect'
import { expect, it } from '@effect/vitest'
import {
  application,
  ApplicationTypeId,
  collectApplications,
  domain,
  feature,
  system
} from '../src/index.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

class Postgres extends application('postgres')<{ readonly connectionString: string }>() {
  static readonly Live: Layer.Layer<Postgres, never, never> = Layer.effect(
    Postgres,
    Effect.acquireRelease(
      Effect.sync(() => ({ connectionString: 'postgres://localhost:5432/test' })),
      () => Effect.void
    )
  )
}

class Redis extends application('redis')<{ readonly url: string }>() {}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

it.effect('application() creates a class with ApplicationTypeId branded on the constructor', () =>
  Effect.sync(() => {
    expect(ApplicationTypeId in Postgres).toBe(true)
    expect((Postgres as any)[ApplicationTypeId]).toBe(ApplicationTypeId)
  })
)

it.effect('application() creates a class whose tag has the correct key', () =>
  Effect.sync(() => {
    expect(Postgres.key).toBe('postgres')
  })
)

it.effect('system() stores application tags in applications field', () =>
  Effect.sync(() => {
    const Platform = system('Platform', { applications: [Postgres as any] })
    expect(Platform.applications).toHaveLength(1)
    expect(Platform.applications[0]!.key).toBe('postgres')
  })
)

it.effect('system() defaults to empty applications array', () =>
  Effect.sync(() => {
    const Platform = system('Platform')
    expect(Platform.applications).toEqual([])
  })
)

it.effect('domain() stores application tags in applications field', () =>
  Effect.sync(() => {
    const Platform = system('Platform')
    const Payments = domain('Payments', Platform, { applications: [Postgres as any] })
    expect(Payments.applications).toHaveLength(1)
    expect(Payments.applications[0]!.key).toBe('postgres')
  })
)

it.effect('domain() without parent stores application tags', () =>
  Effect.sync(() => {
    const Payments = domain('Payments', { applications: [Redis as any] })
    expect(Payments.applications).toHaveLength(1)
    expect(Payments.applications[0]!.key).toBe('redis')
  })
)

it.effect('feature() stores application tags in applications field', () =>
  Effect.sync(() => {
    const Cart = feature('Shopping cart', { applications: [Postgres as any] })
    expect(Cart.applications).toHaveLength(1)
    expect(Cart.applications[0]!.key).toBe('postgres')
  })
)

it.effect('feature() defaults to empty applications array', () =>
  Effect.sync(() => {
    const Cart = feature('Shopping cart')
    expect(Cart.applications).toEqual([])
  })
)

it.effect('collectApplications returns tags from feature AND its ancestors', () =>
  Effect.sync(() => {
    const Platform = system('Platform', { applications: [Redis as any] })
    const Payments = domain('Payments', Platform)
    const Cart = feature('Shopping cart', Payments, { applications: [Postgres as any] })

    const apps = collectApplications([Cart])
    const keys = apps.map((a) => a.key)
    expect(keys).toContain('postgres')
    expect(keys).toContain('redis')
  })
)

it.effect('collectApplications deduplicates by key string', () =>
  Effect.sync(() => {
    const Platform = system('Platform', { applications: [Postgres as any] })
    const Payments = domain('Payments', Platform)
    const Cart = feature('Shopping cart', Payments, { applications: [Postgres as any] })

    const apps = collectApplications([Cart])
    expect(apps.filter((a) => a.key === 'postgres')).toHaveLength(1)
  })
)

it.effect('collectApplications returns [] when no applications declared anywhere', () =>
  Effect.sync(() => {
    const Cart = feature('Shopping cart')
    const apps = collectApplications([Cart])
    expect(apps).toEqual([])
  })
)

it.effect('collectApplications merges tags from multiple features', () =>
  Effect.sync(() => {
    const F1 = feature('F1', { applications: [Postgres as any] })
    const F2 = feature('F2', { applications: [Redis as any] })
    const apps = collectApplications([F1, F2])
    const keys = apps.map((a) => a.key)
    expect(keys).toContain('postgres')
    expect(keys).toContain('redis')
  })
)
