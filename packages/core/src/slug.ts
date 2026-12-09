/**
 * Converts a plain-text name into a URL/path-safe slug.
 *
 * Rules: lowercase, collapse non-alphanumeric runs to a single hyphen,
 * strip leading and trailing hyphens.
 *
 * @example
 * slug("Payments & Billing")  // "payments-billing"
 * slug("I can't add a product")  // "i-cant-add-a-product"
 */
export const slug = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
