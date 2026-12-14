import { basename } from 'node:path'
import type { Dictionary, DictionaryClaim, DictionaryFeature } from '@krudo/agents'
import type { Index } from './claims.js'

// ---------------------------------------------------------------------------
// toDictionary — builds a Dictionary from the claims index
// ---------------------------------------------------------------------------

/**
 * Groups the claims of a package under their feature, as lint groups them.
 * Features with no claim are included. The package name comes from the first
 * claim's `package` field, or falls back to the directory name.
 *
 * `pkgDir` is the package directory relative to the workspace root, as
 * `WorkspacePackage.dir` gives it: empty for the package at the root. A claim
 * or a feature belongs to the package when its `dir` is that or is empty.
 */
export const toDictionary = (index: Index, pkgDir: string): Dictionary => {
  const belongs = (dir: string): boolean => dir === pkgDir || dir === ''
  const pkgName =
    index.claims.find((claim) => belongs(claim.dir))?.package ??
    pkgDir.split('/').filter(Boolean).at(-1) ??
    basename(index.root)

  // Build feature rows in feature-file order, using the features array.
  const featureMap = new Map<string, DictionaryFeature>()
  for (const f of index.features) {
    if (!belongs(f.dir)) continue
    featureMap.set(f.id, {
      id: f.id,
      code: f.code,
      name: f.name,
      system: f.system,
      domain: f.domain,
      context: f.context,
      claims: []
    })
  }

  // Map claims into their feature buckets, in index order.
  for (const claim of index.claims) {
    if (!belongs(claim.dir)) continue
    // Derive the feature id: everything before the last dot-segment of the claim id.
    const featureId = claim.id.slice(0, claim.id.lastIndexOf('.'))
    if (!featureMap.has(featureId)) {
      // Create the feature entry on the fly when it was not in the features array.
      featureMap.set(featureId, {
        id: featureId,
        name: claim.feature,
        system: claim.system,
        domain: claim.domain,
        context: undefined,
        claims: []
      })
    }
    const existing = featureMap.get(featureId)!
    const dictClaim: DictionaryClaim = {
      id: claim.id,
      code: claim.code,
      name: claim.name,
      outcome: claim.meta.outcome,
      givens: claim.givens,
      boundaries: claim.executors
    }
    // Append in place (safe since these objects are only written here).
    ;(existing.claims as Array<DictionaryClaim>).push(dictClaim)
  }

  return { package: pkgName, features: [...featureMap.values()] }
}

/** The names of the givens the claims of an index use, each once, in order of first use. */
export const givenNames = (index: Index): ReadonlyArray<string> => {
  const names: Array<string> = []
  for (const claim of index.claims) {
    for (const given of claim.givens) {
      if (given !== null && !names.includes(given)) names.push(given)
    }
  }
  return names
}

// ---------------------------------------------------------------------------
// sliceDictionary — the part a role is sent
// ---------------------------------------------------------------------------

/** Options for slicing the dictionary. */
export interface SliceOptions {
  /** If given, return only the feature with this exact name. */
  readonly feature?: string | undefined
  /** If given, return only features whose claims include this tag. */
  readonly tag?: string | undefined
}

/**
 * Returns the slice of the dictionary a role is sent.
 * - `feature`: the named feature only.
 * - `tag`: only features that have at least one claim with this boundary.
 * - Neither: the whole dictionary.
 */
export const sliceDictionary = (dictionary: Dictionary, options: SliceOptions): Dictionary => {
  let features = dictionary.features

  if (options.feature !== undefined) {
    features = features.filter((f) => f.name === options.feature)
  }

  if (options.tag !== undefined) {
    features = features.filter((f) => f.claims.some((c) => c.boundaries.includes(options.tag!)))
  }

  return { ...dictionary, features }
}
