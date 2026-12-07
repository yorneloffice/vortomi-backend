import type { FastifyPluginCallback } from 'fastify'
import { z } from 'zod'
import type { Database } from '../../db/client.ts'
import { asAdmin } from '../../http/company-scope.ts'
import { parseInput } from '../../http/validation.ts'
import { type ChannelRemovalService, removalInput } from './channel-removal.ts'

export interface ChannelRemovalRoutesOptions {
  db: Database
  removal: ChannelRemovalService
}

const channelParams = z.object({ channelId: z.uuid() })

/**
 * /tenants/:tenantId/channels/:channelId/disconnect: a company admin takes one of its numbers out of
 * Vortomi (Canales y equipo, mockup web-54). Agents never can: every conversation of it is affected.
 */
export const channelRemovalRoutes: FastifyPluginCallback<ChannelRemovalRoutesOptions> = (app, { db, removal }, done) => {
  app.post('/channels/:channelId/disconnect', async (request) => {
    const { channelId } = parseInput(channelParams, request.params)
    const input = parseInput(removalInput, request.body)
    // Membership and role are proven first; the change runs as the server (numbers and tokens are platform data).
    const { tenantId, userId } = await asAdmin(db, request, (scope) => Promise.resolve({ tenantId: scope.tenantId, userId: scope.member.userId }))
    return removal.remove(tenantId, channelId, input, userId)
  })

  done()
}
