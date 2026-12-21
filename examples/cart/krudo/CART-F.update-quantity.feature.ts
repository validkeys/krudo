import { feature } from '@krudo/core'

// ---------------------------------------------------------------------------
// Update-quantity feature — seams declared, not yet implemented.
//
// Carts.updateQuantity(userId, productId, quantity) in src/domain.ts,
// PATCH /cart/items/<productId> in src/http.ts, and a quantity input on
// /cart are all declared as stubs that die / 404 today. Claims written
// against this feature run and fail — that is the goalpost.
// ---------------------------------------------------------------------------

export const UpdateQuantity = feature('Update quantity', {
  code: 'CART-F.update-quantity'
})

// Re-export givens so requirement files can import from one place.
export { cart, shopper } from './CART-F.shopping-cart.feature.js'
