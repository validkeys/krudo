/** Metadata that can be attached to any level of the hierarchy. */
export interface Meta {
  /** Plain-text description of this level's purpose or constraints. */
  readonly description?: string | undefined
  /** Issue or ticket references, e.g. 'GH-42', 'JIRA-304'. Any tracker format is accepted. */
  readonly tickets?: ReadonlyArray<string> | undefined
  /**
   * Whether the user gets what they came for (`fulfilled`) or is blocked by a
   * system constraint (`constrained`). Optional; absence triggers a lint warning.
   * Only meaningful on `requirement`.
   */
  readonly outcome?: 'fulfilled' | 'constrained' | undefined
  /**
   * Frozen, stable identifier for this node. Format: `<NAMESPACE>-<F|R>.<slug>`.
   * Assigned once and never changed, even if the name is later edited.
   *
   * @example
   * 'CART-F.shopping-cart'   // feature
   * 'CART-R.add-to-cart'     // requirement
   */
  readonly code?: string | undefined
  /**
   * The namespace prefix used when deriving a code for this node, e.g. `'CART'`.
   * Inherited by child nodes that share the same prefix. Ignored once `code` is set.
   */
  readonly namespace?: string | undefined
}

/**
 * Pipeable operator that attaches metadata to any hierarchy node.
 * Later calls merge into earlier ones; later values win on overlap.
 *
 * @example
 * requirement('I cannot pay with an expired card', Checkout, ...givens).pipe(
 *   meta({ outcome: 'constrained', tickets: ['GH-42'] })
 * )
 */
export const meta =
  <T extends { readonly meta: Meta }>(patch: Meta): ((node: T) => T) =>
  (node) => ({
    ...node,
    meta: {
      ...node.meta,
      ...patch,
      tickets:
        [...(node.meta.tickets ?? []), ...(patch.tickets ?? [])].length > 0
          ? [...(node.meta.tickets ?? []), ...(patch.tickets ?? [])]
          : undefined
    }
  })
