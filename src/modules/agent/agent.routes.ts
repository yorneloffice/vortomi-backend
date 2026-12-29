import type { FastifyPluginCallback, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Database } from '../../db/client.ts'
import { asAdmin } from '../../http/company-scope.ts'
import { parseInput } from '../../http/validation.ts'
import type { Knowledge } from '../knowledge/knowledge.ts'
import { AgentDocumentService, documentInputs } from './agent-document-service.ts'
import { AgentSettingsService, settingsInputs } from './agent-settings-service.ts'

export interface AgentRoutesOptions {
  db: Database
  agent: AgentAvailability
}

/** Whether the agent can answer, how much, and what it is made of (null: the knowledge folder has a mistake). */
export interface AgentAvailability {
  modelReady: () => Promise<boolean>
  monthlyCap: number
  knowledge: Knowledge | null
}

/** Without its knowledge the agent is off for everybody, and its settings cannot be read. */
export class AgentUnavailableError extends Error {
  constructor() {
    super('The agent knowledge could not be loaded')
    this.name = 'AgentUnavailableError'
  }
}

const documentParams = z.object({ documentId: z.uuid() })
const documentOf = (request: FastifyRequest) => parseInput(documentParams, request.params).documentId

/** «Ajustes → Agente»: how the agent speaks, what it knows and who attends each topic. Admins only. */
export const agentRoutes: FastifyPluginCallback<AgentRoutesOptions> = (app, { db, agent: { modelReady, monthlyCap, knowledge } }, done) => {
  if (!knowledge) {
    const unavailable = () => Promise.reject(new AgentUnavailableError())
    app.get('/agent', unavailable)
    app.put('/agent', unavailable)
    done()
    return
  }
  const documents = new AgentDocumentService(knowledge.platform.settings.content.max_documents)
  const settings = new AgentSettingsService(knowledge, documents, modelReady, monthlyCap)
  const inputs = { ...settingsInputs(knowledge), document: documentInputs(knowledge) }

  app.get('/agent', (request) => asAdmin(db, request, (scope) => settings.view(scope)))
  app.put('/agent', (request) => asAdmin(db, request, (scope) => settings.saveBehaviour(scope, parseInput(inputs.behaviour, request.body))))
  app.put('/agent/areas', (request) => asAdmin(db, request, (scope) => settings.saveAreas(scope, parseInput(inputs.areas, request.body))))
  app.put('/agent/facts', (request) => asAdmin(db, request, (scope) => settings.saveFacts(scope, parseInput(inputs.facts, request.body))))

  app.post('/agent/documents', async (request, reply) =>
    reply.code(201).send(await asAdmin(db, request, (scope) => documents.create(scope, parseInput(inputs.document.create, request.body)))),
  )
  app.put('/agent/documents/:documentId', (request) => asAdmin(db, request, (scope) => documents.update(scope, documentOf(request), parseInput(inputs.document.update, request.body))))
  app.delete('/agent/documents/:documentId', async (request, reply) => {
    await asAdmin(db, request, (scope) => documents.remove(scope, documentOf(request)))
    return reply.code(204).send()
  })
  done()
}
