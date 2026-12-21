import type { Cart, Product } from './domain.js'

type CartWithTotal = Cart & { readonly total: number }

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
      .then((c) => { document.getElementById('cart-count').textContent = String(c.items.reduce((n, i) => n + i.quantity, 0)) })
  refreshCount()
</script>
</body>
</html>`

const money = (cents: number) => `\u00a3${(cents / 100).toFixed(2)}`

export const indexPage = (products: ReadonlyArray<Product>): string =>
  layout(
    'Shop',
    `<h1>Products</h1><ul>${products
      .map((p) => `<li><a href="/products/${p.slug}">${p.name}</a> ${money(p.price)}</li>`)
      .join('')}</ul>`
  )

export const productPage = (product: Product): string =>
  layout(
    product.name,
    `<h1>${product.name}</h1>
<p>${money(product.price)}</p>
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
          ` <form class="update-form" data-product-id="${item.productId}" style="display:inline">` +
          `<input name="quantity" type="number" value="${item.quantity}" min="1">` +
          `<button type="submit">Update</button>` +
          `</form>` +
          ` <button data-testid="remove-${item.productId}" type="button">Remove</button></li>`
      )
      .join('')}</ul>
<p id="cart-total">${money(cart.total)}</p>
<script>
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
      const total = document.getElementById('cart-total')
      if (total) total.textContent = '\u00a3' + (cart.total / 100).toFixed(2)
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
      const total = document.getElementById('cart-total')
      if (total) total.textContent = '\u00a3' + (cart.total / 100).toFixed(2)
    }
  })
</script>`
  )

export const notFoundPage = (): string => layout('Not found', '<h1>Not found</h1>')

export const loginPage = (): string =>
  layout(
    'Sign in',
    `<h1>Sign in</h1>
<form id="login">
  <label>Name <input name="name" autocomplete="off"></label>
  <button type="submit">Sign in</button>
</form>
<p id="status" role="status"></p>
<script>
  document.getElementById('login').onsubmit = async (event) => {
    event.preventDefault()
    const name = new FormData(event.target).get('name')
    const res = await fetch('/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) })
    if (res.ok) location.href = '/'
    else document.getElementById('status').textContent = 'Unknown user'
  }
</script>`
  )
