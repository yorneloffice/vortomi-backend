import type { FastifyPluginCallback } from 'fastify'
import { z } from 'zod'
import { identityOf } from '../../http/authenticate.ts'
import { parseInput } from '../../http/validation.ts'
import { type ModelRoster, aiModelsInput } from '../agent/model-roster.ts'

const nameParams = z.object({ name: z.string().min(1).max(80) })

/**
 * /platform/ai-models (mockup web-66): which models answer the customers of every company. Registered
 * inside platformRoutes, so its guard (super admin with the second factor) runs first. The list
 * always comes back whole.
 */
export const aiModelRoutes: FastifyPluginCallback<{ models: ModelRoster }> = (app, { models }, done) => {
  app.get('/ai-models', async () => ({ models: await models.view() }))

  app.put('/ai-models', async (request) => {
    await models.save(parseInput(aiModelsInput, request.body), identityOf(request).userId)
    return { models: await models.view() }
  })

  app.post('/ai-models/:name/test', (request) => models.probe(parseInput(nameParams, request.params).name))
  done()
}
