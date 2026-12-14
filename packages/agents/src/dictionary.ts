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
 * The context comes before the claims. Each claim is on one line, followed by
 * its givens and the boundaries it is proven at. A claim with no code shows its
 * id, so a role can name it.
 */
export const renderDictionary = (dictionary: Dictionary): string => {
  const lines: Array<string> = [`# ${dictionary.package}`]
  for (const feature of dictionary.features) {
    lines.push('')
    lines.push(`## ${feature.name}`)
    // Labelled, so a role does not take the code for the feature's system.
    if (feature.code) lines.push(`code ${feature.code}`)
    const place = [feature.system, feature.domain].filter((s): s is string => s !== undefined && s !== '')
    if (place.length > 0) lines.push(`${place.join(' › ')}`)
    if (feature.context) {
      lines.push('')
      lines.push(feature.context)
    }
    if (feature.claims.length > 0) {
      lines.push('')
      for (const claim of feature.claims) {
        const outcome = claim.outcome ? ` [${claim.outcome}]` : ''
        // A role may name a claim by code or by id; show the id when there is no code.
        lines.push(`- ${claim.name}${outcome} (${claim.code ?? claim.id})`)
        const givens = claim.givens.filter((g): g is string => g !== null)
        const details = [
          givens.length > 0 ? `given ${givens.join(', ')}` : '',
          claim.boundaries.length > 0 ? `at ${claim.boundaries.join(', ')}` : ''
        ].filter((d) => d !== '')
        if (details.length > 0) lines.push(`  ${details.join('; ')}`)
      }
    }
  }
  return lines.join('\n')
}
