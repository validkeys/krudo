/**
 * Shared browser interaction helpers for cart claim files.
 *
 * Rules (b9): helpers are named after user intent, not mechanics.
 * Rules (b7): role-based selectors are used throughout.
 * Every helper accepts a Playwright Page and the WebHandle so callers
 * share a single Effect.gen context without re-yielding Web.
 */
import { Effect } from 'effect'
import type { Page } from '@playwright/test'
import type { WebHandle } from '../executors/web.js'

// ---------------------------------------------------------------------------
// Product page
// ---------------------------------------------------------------------------

/** Navigate to a product's detail page. */
export const navigateToProduct = (
  page: Page,
  web: WebHandle,
  product: { readonly slug: string }
): Effect.Effect<void> =>
  Effect.promise(() => page.goto(`${web.origin}/products/${product.slug}`))

/** Navigate to a product's detail page, click "Add to cart", and wait for the
 * status element to confirm the POST completed before returning. This prevents
 * a race where navigating to /cart happens before the item is persisted. */
export const addProductToCart = (
  page: Page,
  web: WebHandle,
  product: { readonly slug: string }
): Effect.Effect<void> =>
  Effect.promise(async () => {
    await page.goto(`${web.origin}/products/${product.slug}`)
    await page.getByRole('button', { name: 'Add to cart' }).click()
    await page.locator('#status').waitFor({ state: 'visible' })
  })

/**
 * Navigate to a product's detail page, click "Add to cart", and wait for
 * the status element to confirm the item was accepted before continuing.
 * Use when the next step requires the item to be in the cart (e.g. navigating
 * to /cart to see it listed).
 */
export const addProductToCartAndWait = (
  page: Page,
  web: WebHandle,
  product: { readonly slug: string }
): Effect.Effect<void> =>
  Effect.promise(async () => {
    await page.goto(`${web.origin}/products/${product.slug}`)
    await page.getByRole('button', { name: 'Add to cart' }).click()
    await page.locator('#status').waitFor({ state: 'visible' })
  })

// ---------------------------------------------------------------------------
// Cart page
// ---------------------------------------------------------------------------

/** Navigate to the cart page. */
export const navigateToCart = (page: Page, web: WebHandle): Effect.Effect<void> =>
  Effect.promise(() => page.goto(`${web.origin}/cart`))

// ---------------------------------------------------------------------------
// Entity-scoped locator helpers (b8: defined once, not reconstructed inline)
// ---------------------------------------------------------------------------

/** The `data-testid` attribute value for the remove button of a specific product. */
export const removeButtonTestId = (productId: string): string => `remove-${productId}`

/** The `data-testid` attribute value for the quantity input of a specific product. */
export const quantityInputTestId = (productId: string): string => `quantity-input-${productId}`

/** The `data-testid` attribute value for the update form of a specific product. */
export const updateFormTestId = (productId: string): string => `update-form-${productId}`
