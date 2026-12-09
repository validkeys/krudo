import { Effect } from 'effect'
import { feature, given } from '@krudo/core'

export const signsIn = feature('I can sign in', given(Effect.succeed({ name: 'Sam' })))
