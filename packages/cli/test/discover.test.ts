import { describe, expect, it } from 'vitest'
import { inferRoutes } from '../src/discover.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Minimal opts with all fields empty; override per test. */
const opts = (overrides: Partial<Parameters<typeof inferRoutes>[0]> = {}): Parameters<typeof inferRoutes>[0] => ({
  claimCode: 'TEST-R.test',
  requirementName: '',
  givenNames: [],
  actSource: '',
  ...overrides
})

// ---------------------------------------------------------------------------
// Evidence source 1: page.goto() calls in actSource
// ---------------------------------------------------------------------------

describe('inferRoutes – evidence source 1: page.goto()', () => {
  it('extracts a plain path from page.goto(`${web.origin}/cart`)', () => {
    const routes = inferRoutes(opts({ actSource: 'page.goto(`${web.origin}/cart`)' }))
    expect(routes).toContain('/cart')
  })

  it('substitutes a template slug with discovery-probe', () => {
    const routes = inferRoutes(
      opts({ actSource: 'page.goto(`${web.origin}/products/${product.slug}`)' })
    )
    expect(routes).toContain('/products/discovery-probe')
  })

  it('handles a single-quoted goto path with no template origin prefix', () => {
    const routes = inferRoutes(opts({ actSource: "page.goto('/checkout')" }))
    expect(routes).toContain('/checkout')
  })

  it('with empty actSource falls back to other sources (at minimum returns /)', () => {
    const routes = inferRoutes(opts({ actSource: '' }))
    expect(routes).toContain('/')
  })

  it('deduplicates when goto and another source agree on the same path', () => {
    // Both goto and requirementName → /cart
    const routes = inferRoutes(
      opts({
        actSource: 'page.goto(`${web.origin}/cart`)',
        requirementName: 'The cart page shows all items'
      })
    )
    const cartCount = routes.filter((r) => r === '/cart').length
    expect(cartCount).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Evidence source 2: given names
// ---------------------------------------------------------------------------

describe('inferRoutes – evidence source 2: given names', () => {
  it("givenNames: ['cart', 'shopper'] → includes /cart and /", () => {
    const routes = inferRoutes(opts({ givenNames: ['cart', 'shopper'] }))
    expect(routes).toContain('/cart')
    expect(routes).toContain('/')
  })

  it("givenNames: ['viewable'] → includes /products/discovery-probe", () => {
    const routes = inferRoutes(opts({ givenNames: ['viewable'] }))
    expect(routes).toContain('/products/discovery-probe')
  })

  it("givenNames: ['knownUser'] → includes /login", () => {
    const routes = inferRoutes(opts({ givenNames: ['knownUser'] }))
    expect(routes).toContain('/login')
  })

  it("givenNames: ['product'] → includes /products/discovery-probe", () => {
    const routes = inferRoutes(opts({ givenNames: ['product'] }))
    expect(routes).toContain('/products/discovery-probe')
  })

  it("givenNames: ['signIn'] → includes /login", () => {
    const routes = inferRoutes(opts({ givenNames: ['signIn'] }))
    expect(routes).toContain('/login')
  })
})

// ---------------------------------------------------------------------------
// Evidence source 3: requirement name keywords
// ---------------------------------------------------------------------------

describe('inferRoutes – evidence source 3: requirement name keywords', () => {
  it('product page requirement → includes /products/discovery-probe', () => {
    const routes = inferRoutes(
      opts({
        requirementName:
          'The product page shows Added to cart after a successful add'
      })
    )
    expect(routes).toContain('/products/discovery-probe')
  })

  it('sign-in requirement → includes /login', () => {
    const routes = inferRoutes(
      opts({ requirementName: 'Signing in with an unknown name is rejected' })
    )
    expect(routes).toContain('/login')
  })

  it('cart requirement → includes /cart', () => {
    const routes = inferRoutes(
      opts({
        requirementName: 'The cart page lists each item with a quantity input'
      })
    )
    expect(routes).toContain('/cart')
  })

  it('"added to cart" keyword → includes /products/discovery-probe', () => {
    const routes = inferRoutes(
      opts({ requirementName: 'The status says Added to cart' })
    )
    expect(routes).toContain('/products/discovery-probe')
  })
})

// ---------------------------------------------------------------------------
// Invariants
// ---------------------------------------------------------------------------

describe('inferRoutes – invariants', () => {
  it('always includes / regardless of inputs', () => {
    const routes = inferRoutes(opts())
    expect(routes).toContain('/')
  })

  it('always includes / even when other paths are found', () => {
    const routes = inferRoutes(
      opts({ givenNames: ['cart'], requirementName: 'Signing in with valid credentials works' })
    )
    expect(routes).toContain('/')
  })

  it('no duplicates when multiple sources agree on the same path', () => {
    // cart given + cart in requirementName
    const routes = inferRoutes(
      opts({ givenNames: ['cart'], requirementName: 'The cart page is empty after removing items' })
    )
    const cartCount = routes.filter((r) => r === '/cart').length
    expect(cartCount).toBe(1)
  })

  it('empty inputs return at least [/]', () => {
    const routes = inferRoutes(opts())
    expect(routes.length).toBeGreaterThanOrEqual(1)
    expect(routes[0]).toBe('/')
  })

  it('no duplicate root path even when act source contains a full URL', () => {
    // If the act source gives a full URL we strip the origin, leaving '/', and do not add a second root.
    const routes = inferRoutes(
      opts({ actSource: `page.goto('http://localhost:3000/')` })
    )
    // The stripped path is '', which is falsy; root is added by the fallback.
    const rootCount = routes.filter((r) => r === '/').length
    expect(rootCount).toBe(1)
  })

  it('all results are bare paths starting with /', () => {
    const routes = inferRoutes(
      opts({ givenNames: ['cart', 'viewable', 'knownUser'], requirementName: 'sign in page' })
    )
    for (const r of routes) {
      expect(r.startsWith('/')).toBe(true)
    }
  })
})
