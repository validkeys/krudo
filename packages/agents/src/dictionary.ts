/**
 * The dictionary a role reads: a compact view of what the product does,
 * feature by feature. packages/agents must not import packages/cli, so the
 * shape is defined here and the CLI maps its index onto it (packages/cli/src/dictionary.ts).
 */

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

/** One claim in the dictionary: the data a role needs to understand it. */
export interface DictionaryClaim {
  /** Stable dot-path id, e.g. `'shopping-cart.i-can-add-a-product'`. */
  readonly id: string
  /** Frozen global code, e.g. `'CART-R.add-to-cart'`. Absent when not assigned. */
  readonly code?: string | undefined
  /** The requirement's plain-text name. */
  readonly name: string
  /**
   * The fulfilled/constrained outcome, or undefined when not set.
   * A role uses this to understand the system's promises and constraints.
   */
  readonly outcome?: string | undefined
  /** The givens by export name; null when exported from an anonymous location. */
  readonly givens: ReadonlyArray<string | null>
  /** The executor boundary names (tag keys). Empty when no executor is registered. */
  readonly boundaries: ReadonlyArray<string>
}

/** One feature in the dictionary, with its claims. */
export interface DictionaryFeature {
  /** Stable dot-path id, e.g. `'shopping-cart'`. */
  readonly id: string
  /** Frozen global code, e.g. `'CART-F.shopping-cart'`. Absent when not assigned. */
  readonly code?: string | undefined
  /** The feature's plain-text name. */
  readonly name: string
  /** The parent system's plain-text name, if any. */
  readonly system?: string | undefined
  /** The parent domain's plain-text name, if any. */
  readonly domain?: string | undefined
  /**
   * The business context attached to the feature.
   * Rendered before the claims so a reader understands the area first.
   */
  readonly context?: string | undefined
  /** The claims of this feature, in index order. */
  readonly claims: ReadonlyArray<DictionaryClaim>
}

/** The dictionary for one package: package name and its features. */
export interface Dictionary {
  /** The package name, e.g. `'@krudo/example-cart'`. */
  readonly package: string
  /** All features, each with its claims. Features with no claim are included. */
  readonly features: ReadonlyArray<DictionaryFeature>
}

// ---------------------------------------------------------------------------
// renderDictionary
// ---------------------------------------------------------------------------

/**
 * Renders a dictionary as compact text, feature by feature.
 * The context comes before the claims. Each claim is on one line.
 */
export const renderDictionary = (dictionary: Dictionary): string => {
  const lines: Array<string> = [`# ${dictionary.package}`]
  for (const feature of dictionary.features) {
    lines.push('')
    lines.push(`## ${feature.name}${feature.code ? ` (${feature.code})` : ''}`)
    if (feature.context) {
      lines.push('')
      lines.push(feature.context)
    }
    if (feature.claims.length > 0) {
      lines.push('')
      for (const claim of feature.claims) {
        const outcome = claim.outcome ? ` [${claim.outcome}]` : ''
        const code = claim.code ? ` (${claim.code})` : ''
        lines.push(`- ${claim.name}${outcome}${code}`)
      }
    }
  }
  return lines.join('\n')
}
