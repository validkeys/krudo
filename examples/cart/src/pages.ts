import type { Cart, Product } from './domain.js'
import { findCart } from './db.js'

type CartWithTotal = Cart & { readonly subtotal: number; readonly tax: number; readonly total: number }

const layout = (title: string, body: string) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title></head>
<body>
<header><a href="/">Shop</a> <a href="/cart">Cart</a> <span id="cart-count"></span></header>
<main>${body}</main>
<script>
  const refreshCount = () =>
    fetch('/cart')
      .then((r) => (r.ok ? r.json() : { items: [] }))
      .then((c) => { document.getElementById('cart-count').textContent = String(c.items.length) })
  refreshCount()
</script>
</body>
</html>`

const money = (cents: number) => `\u00a3${(cents / 100).toFixed(2)}`

export const indexPage = (products: ReadonlyArray<Product>): string =>
  layout(
    'Shop',
    `<h1>Products</h1><ul>${products
      .map(
        (p) =>
          `<li><a href="/products/${p.slug}" data-testid="product-name-${p.slug}">${p.name}</a>` +
          ` <span data-testid="product-price-${p.slug}">${money(p.price)}</span></li>`
      )
      .join('')}</ul>`
  )

export const productPage = (product: Product): string =>
  layout(
    product.name,
    `<h1 data-testid="product-name">${product.name}</h1>
<p data-testid="product-price">${money(product.price)}</p>
<button id="add" type="button">Add to cart</button>
<p id="status" role="status"></p>
<script>
  document.getElementById('add').onclick = async () => {
    const res = await fetch('/cart/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productId: ${JSON.stringify(product.id)}, quantity: 1 })
    })
    if (res.status === 401) { location.href = '/login'; return }
    document.getElementById('status').textContent =
      res.status === 201 ? 'Added to cart' : res.status === 409 ? 'Out of stock' : 'Something went wrong'
    refreshCount()
  }
</script>`
  )

export const cartPage = (cart: CartWithTotal): string =>
  layout(
    'Cart',
    `<h1>Your cart</h1>
<ul id="cart-items">${cart.items
      .map(
        (item) =>
          `<li data-product-id="${item.productId}">${item.productId} × ${item.quantity}` +
          ` <form class="update-form" data-testid="update-form-${item.productId}" data-product-id="${item.productId}" style="display:inline">` +
          `<input data-testid="quantity-input-${item.productId}" name="quantity" type="number" value="${item.quantity}" min="1">` +
          `<button type="submit">Update</button>` +
          `</form>` +
          ` <button data-testid="remove-${item.productId}" type="button">Remove</button></li>`
      )
      .join('')}</ul>
<p id="cart-total">${money(cart.total)}</p>
<section id="cart-summary" aria-label="Order summary">
  <dl>
    <dt>Subtotal</dt><dd id="cart-subtotal" data-testid="cart-subtotal"><span data-testid="subtotal">${money(cart.subtotal)}</span></dd>
    <dt>Tax (20%)</dt><dd id="cart-tax" data-testid="cart-tax">${money(cart.tax)}</dd>
    <dt><strong>Total</strong></dt><dd id="cart-total-summary" data-testid="cart-total"><strong>${money(cart.total)}</strong></dd>
  </dl>
</section>
<script>
  const fmt = (cents) => '\u00a3' + (cents / 100).toFixed(2)
  const refreshSummary = (cart) => {
    const total = document.getElementById('cart-total')
    if (total) total.textContent = fmt(cart.total)
    // The subtotal lives in the span inside the dd — writing to the dd would
    // wipe the span and every observer of it.
    const subtotal = document.querySelector('[data-testid="subtotal"]') ?? document.getElementById('cart-subtotal')
    if (subtotal) subtotal.textContent = fmt(cart.subtotal)
    const tax = document.getElementById('cart-tax')
    if (tax) tax.textContent = fmt(cart.tax)
    const totalSummary = document.getElementById('cart-total-summary')
    if (totalSummary) totalSummary.innerHTML = '<strong>' + fmt(cart.total) + '</strong>'
  }
  document.getElementById('cart-items').addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-testid^="remove-"]')
    if (!btn) return
    const li = btn.closest('li[data-product-id]')
    const productId = li && li.getAttribute('data-product-id')
    if (!productId) return
    const res = await fetch('/cart/items/' + productId, { method: 'DELETE' })
    if (res.status === 401) { location.href = '/login'; return }
    if (res.ok) {
      const cart = await res.json()
      li.remove()
      refreshCount()
      refreshSummary(cart)
    }
  })
  document.getElementById('cart-items').addEventListener('submit', async (event) => {
    event.preventDefault()
    const form = event.target.closest('form.update-form')
    if (!form) return
    const productId = form.getAttribute('data-product-id')
    if (!productId) return
    const quantity = Number(form.querySelector('input[name="quantity"]').value)
    const res = await fetch('/cart/items/' + productId, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quantity })
    })
    if (res.status === 401) { location.href = '/login'; return }
    if (res.ok) {
      const cart = await res.json()
      const li = form.closest('li[data-product-id]')
      const updatedItem = cart.items.find((i) => i.productId === productId)
      if (li && updatedItem) {
        const textNode = li.firstChild
        if (textNode) textNode.textContent = productId + ' \u00d7 ' + updatedItem.quantity + ' '
        form.querySelector('input[name="quantity"]').value = updatedItem.quantity
      }
      refreshCount()
      refreshSummary(cart)
    }
  })
</script>`
  )

export const notFoundPage = (): string => layout('Not found', '<h1 data-testid="not-found">Not found</h1>')

export const loginPage = (): string =>
  layout(
    'Sign in',
    `<h1>Sign in</h1>
<form id="login">
  <label>Name <input name="name" data-testid="login-name" autocomplete="off"></label>
  <button type="submit" data-testid="login-submit">Sign in</button>
</form>
<p id="status" role="status"></p>
<script>
  document.getElementById('login').onsubmit = async (event) => {
    event.preventDefault()
    const name = new FormData(event.target).get('name')
    const res = await fetch('/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) })
    if (res.ok) location.href = '/'
    else {
      const statusEl = document.getElementById('status')
      statusEl.textContent = 'Unknown user'
      statusEl.setAttribute('data-testid', 'login-error')
    }
  }
</script>`
  )
