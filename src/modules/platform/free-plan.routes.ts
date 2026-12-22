import type { FastifyPluginCallback } from 'fastify'
import { parseInput } from '../../http/validation.ts'
import { type FreePlanService, freePlanInput } from '../subscriptions/free-plan.ts'

/**
 * /platform/free-plan (mockup web-57): the free plan every new company gets. Registered inside
 * platformRoutes, so its guard (super admin with the second factor) runs first.
 */
export const freePlanRoutes: FastifyPluginCallback<{ freePlan: FreePlanService }> = (app, { freePlan }, done) => {
  app.get('/free-plan', () => freePlan.settings())
  app.put('/free-plan', (request) => freePlan.save(parseInput(freePlanInput, request.body)))
  done()
}
