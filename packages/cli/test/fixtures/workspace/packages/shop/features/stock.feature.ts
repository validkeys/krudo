import { Effect } from 'effect'
import { context, feature, given, requirement } from '@krudo/core'
import { shopper } from './cart.feature.js'

const product = given(Effect.succeed({ slug: 'coffee' }))

export const Stock = feature('Stock').pipe(context('Whether a product can be bought.'))

export const showsStock = requirement('I can see whether a product is in stock', Stock, shopper, product)

export const notAFeature = 'exported values that are not features are ignored'
