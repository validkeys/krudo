import { Effect } from 'effect'
import { feature, given } from '@krudo/core'
import { shopper } from './cart.feature.js'

const product = given(Effect.succeed({ slug: 'coffee' }))

export const showsStock = feature('I can see whether a product is in stock', shopper, product)

export const notAFeature = 'exported values that are not features are ignored'
