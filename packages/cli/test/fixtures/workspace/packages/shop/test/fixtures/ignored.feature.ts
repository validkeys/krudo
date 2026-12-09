import { Effect } from 'effect'
import { feature, given } from '@krudo/core'

// Sample data for the CLI's own tests. krudo skips directories named `fixtures`,
// so this is never listed as a claim of the package that holds it.
export const neverIndexed = feature('a feature inside a fixtures directory is not a claim', given(Effect.void))
