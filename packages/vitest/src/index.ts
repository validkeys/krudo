import { it } from '@effect/vitest'
import { type Feature, plan, type RegisterOptions } from '@krudo/core'

export { VacuousPass, type RegisterOptions } from '@krudo/core'

/** Registers every executor of a feature as its own `it.effect` test. */
export const register = (feature: Feature, options: RegisterOptions): void => {
  for (const t of plan(feature, options)) {
    it.effect(t.name, () => t.effect)
  }
}
