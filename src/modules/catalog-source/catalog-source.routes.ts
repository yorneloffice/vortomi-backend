import type { FastifyPluginCallback, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Database } from '../../db/client.ts'
import type { CatalogChangeOrigin } from '../../db/schema/enums.ts'
import { identityOf } from '../../http/authenticate.ts'
import { asAdmin, companyOf, inCompany } from '../../http/company-scope.ts'
import { parseInput } from '../../http/validation.ts'
import { type CatalogConnectionService, enableConnectionInput, saveConnectionInput, testConnectionInput } from './catalog-connection-service.ts'

const tenantParams = z.object({ tenantId: z.uuid() })

export interface CatalogSourceRoutesOptions {
  connections: CatalogConnectionService
  from: CatalogChangeOrigin
  /** Proves the caller may configure the company of the URL, and answers its id. */
  authorize: (request: FastifyRequest) => Promise<string>
}

/**
 * /tenants/:tenantId/catalog-source: the company's own API (Ajustes → Inventario). The same routes
 * serve the console; each side brings who may. Every change answers with the whole card.
 */
const catalogSourceRoutes: FastifyPluginCallback<CatalogSourceRoutesOptions> = (app, { connections, from, authorize }, done) => {
  const path = '/tenants/:tenantId/catalog-source'
  const actor = (request: FastifyRequest) => ({ userId: identityOf(request).userId, from })

  app.get(path, async (request) => connections.view(await authorize(request), from))

  // POST, not GET: the address and the key travel in the body, never in a URL that gets logged.
  app.post(`${path}/test`, async (request) => {
    const tenantId = await authorize(request)
    return connections.test(tenantId, parseInput(testConnectionInput, request.body))
  })
  app.post(`${path}/check`, async (request) => connections.check(await authorize(request)))

  app.put(path, async (request) => {
    const tenantId = await authorize(request)
    const saved = await connections.save(tenantId, parseInput(saveConnectionInput, request.body), actor(request))
    return { ...(await connections.view(tenantId, from)), saved }
  })
  app.put(`${path}/enabled`, async (request) => {
    const tenantId = await authorize(request)
    await connections.setEnabled(tenantId, parseInput(enableConnectionInput, request.body).enabled, actor(request))
    return connections.view(tenantId, from)
  })
  app.delete(path, async (request) => {
    const tenantId = await authorize(request)
    await connections.remove(tenantId)
    return connections.view(tenantId, from)
  })

  done()
}

/** For the company: its admins configure it; everyone may know whether it is in use (Inventario). */
export const companyCatalogSourceRoutes: FastifyPluginCallback<{ db: Database; connections: CatalogConnectionService }> = (app, { db, connections }, done) => {
  void app.register(catalogSourceRoutes, { connections, from: 'company', authorize: (request) => asAdmin(db, request, (scope) => Promise.resolve(scope.tenantId)) })
  app.get('/tenants/:tenantId/catalog-source/status', async (request) => {
    await inCompany(db, request, () => Promise.resolve())
    return { usesApi: await connections.usesApi(companyOf(request).tenantId) }
  })
  done()
}

/** For the console (its guard is the platform routes'). */
export const platformCatalogSourceRoutes: FastifyPluginCallback<{ connections: CatalogConnectionService }> = (app, { connections }, done) => {
  void app.register(catalogSourceRoutes, { connections, from: 'console', authorize: (request) => Promise.resolve(parseInput(tenantParams, request.params).tenantId) })
  done()
}
