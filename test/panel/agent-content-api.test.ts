// «Ajustes → Agente»: the information sheets, the short facts and who attends each area. Admins
// only, closed lists, and never a sheet of another company.
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildTestApp } from '../helpers/app.ts'
import { bearer, seedMembership, seedUser } from '../helpers/auth.ts'
import { knowledge } from '../helpers/platform.ts'
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.ts'
import { type SeededTenant, seedTwoTenants } from '../helpers/tenants.ts'

interface View {
  documents: { id: string; title: string; active: boolean; answers: object | null }[]
  areas: { id: string; mode: string }[]
  facts: { key: string; value: string }[]
  rules: { id: string; choice: string }[]
  suggested: { id: string; questions: object[] }[]
}

let t: TestDatabase
let app: FastifyInstance
let a: SeededTenant
let b: SeededTenant
const who = { laura: '', carlos: '', pedro: '' }

beforeAll(async () => {
  t = await createTestDatabase()
  ;({ a, b } = await seedTwoTenants(t.db))
  who.laura = await seedUser(t.db, 'Laura')
  who.carlos = await seedUser(t.db, 'Carlos')
  who.pedro = await seedUser(t.db, 'Pedro')
  await seedMembership(t.db, a.tenantId, who.laura, { role: 'admin' })
  await seedMembership(t.db, a.tenantId, who.carlos)
  await seedMembership(t.db, b.tenantId, who.pedro, { role: 'admin' })
  app = await buildTestApp(t.db)
})
afterAll(async () => {
  await app.close()
  await t.close()
})

const call = async (userId: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, payload?: object, tenantId = a.tenantId) =>
  app.inject({ method, url: `/api/tenants/${tenantId}${path}`, headers: await bearer(userId), ...(payload ? { payload } : {}) })
const view = async (userId = who.laura, tenantId = a.tenantId) => (await call(userId, 'GET', '/agent', undefined, tenantId)).json<View>()

const sheet = { area: 'information', title: 'Garantía', summary: 'Si damos garantía.', body: 'Damos 3 meses de garantía.' }

describe('information sheets', () => {
  it('are created, changed, turned off and removed, only in their company', async () => {
    const created = await call(who.laura, 'POST', '/agent/documents', { ...sheet, title: '  Garantía\n del taller ', templateId: 'warranty', answers: { warranty: '3_months' } })
    expect(created.statusCode).toBe(201)
    const { id } = created.json<{ id: string }>()
    expect(created.json()).toMatchObject({ title: 'Garantía del taller', active: true, templateId: 'warranty', answers: { warranty: '3_months' } })

    const changed = await call(who.laura, 'PUT', `/agent/documents/${id}`, { ...sheet, active: false, answers: null })
    expect(changed.json()).toMatchObject({ id, title: 'Garantía', active: false, templateId: 'warranty', answers: null })
    expect((await view()).documents).toHaveLength(1)

    // Company B neither sees it nor reaches it by its id.
    expect((await view(who.pedro, b.tenantId)).documents).toEqual([])
    expect((await call(who.pedro, 'PUT', `/agent/documents/${id}`, sheet, b.tenantId)).json()).toEqual({ error: 'agent_document_not_found' })
    expect((await call(who.pedro, 'DELETE', `/agent/documents/${id}`, undefined, b.tenantId)).statusCode).toBe(404)

    expect((await call(who.laura, 'POST', '/agent/documents', { ...sheet, templateId: 'warranty' })).json()).toEqual({ error: 'agent_document_exists' })
    expect((await call(who.laura, 'DELETE', `/agent/documents/${id}`)).statusCode).toBe(204)
    expect((await view()).documents).toEqual([])
  })

  it('refuse what the limits and lists do not allow', async () => {
    const refused = [
      { ...sheet, body: '   ' },
      { ...sheet, body: 'x'.repeat(4001) },
      { ...sheet, area: 'kitchen' },
      { ...sheet, templateId: 'not-ours' },
      { ...sheet, answers: { warranty: '3_months' } },
    ]
    for (const body of refused) expect((await call(who.laura, 'POST', '/agent/documents', body)).statusCode).toBe(400)
    expect((await call(who.carlos, 'POST', '/agent/documents', sheet)).json()).toEqual({ error: 'admin_required' })
  })

  it('stop at the limit of sheets per company', async () => {
    const { max_documents: max } = knowledge.platform.settings.content
    for (let i = 0; i < max; i++) expect((await call(who.pedro, 'POST', '/agent/documents', { ...sheet, title: `Tema ${i}` }, b.tenantId)).statusCode).toBe(201)
    expect((await call(who.pedro, 'POST', '/agent/documents', sheet, b.tenantId)).json()).toEqual({ error: 'agent_document_limit' })
  })
})

describe('areas, facts and the adjustable rule', () => {
  const modes = async () => Object.fromEntries((await view()).areas.map((area) => [area.id, area.mode]))

  it('claims start with a person and the rest with the agent; one change leaves the others alone', async () => {
    expect(await modes()).toEqual({ information: 'answers', sales: 'answers', payments: 'answers', deliveries: 'answers', claims: 'hands_off' })
    await call(who.laura, 'PUT', '/agent/areas', { modes: { payments: 'hands_off' } })
    await call(who.laura, 'PUT', '/agent/areas', { modes: { claims: 'answers' } })
    expect(await modes()).toEqual({ information: 'answers', sales: 'answers', payments: 'hands_off', deliveries: 'answers', claims: 'answers' })
  })

  it('refuses a mode that is not programmed, an unknown area and an agent of the team', async () => {
    expect((await call(who.laura, 'PUT', '/agent/areas', { modes: { sales: 'answers_and_notifies' } })).statusCode).toBe(400)
    expect((await call(who.laura, 'PUT', '/agent/areas', { modes: { kitchen: 'answers' } })).statusCode).toBe(400)
    expect((await call(who.carlos, 'PUT', '/agent/areas', { modes: {} })).json()).toEqual({ error: 'admin_required' })
  })

  it('saves the facts and the choices without touching the rest of the settings', async () => {
    await call(who.laura, 'PUT', '/agent', { enabled: true, assistantName: 'Ana', tone: 'formal', schedule: 'always', humanPauseMinutes: 5, ruleChoices: { own_name: 'always' } })
    await call(who.laura, 'PUT', '/agent/facts', { facts: { address: ' Av. Bolívar ' } })
    // An older panel sends no choices, and still the text box that no longer exists.
    const old = await call(who.laura, 'PUT', '/agent', { enabled: true, assistantName: 'Ana', tone: 'brief', schedule: 'always', businessInfo: 'x' })
    expect(old.json()).toMatchObject({ enabled: true, tone: 'brief', businessInfo: '' })
    const saved = await view()
    expect(saved.rules).toMatchObject([{ id: 'own_name', choice: 'always' }])
    expect(saved.facts.filter((f) => f.value)).toMatchObject([{ key: 'address', value: 'Av. Bolívar', shown: 'always' }])
    // The networks are saved one by one, and an empty one is removed.
    await call(who.laura, 'PUT', '/agent/facts', { facts: { tiktok: '@repuestos', facebook: 'Repuestos A' } })
    await call(who.laura, 'PUT', '/agent/facts', { facts: { facebook: '' } })
    expect((await view()).facts.filter((f) => f.value).map((f) => f.key)).toEqual(['address', 'tiktok'])
    expect((await call(who.laura, 'PUT', '/agent/facts', { facts: { price: '1' } })).statusCode).toBe(400)
    expect((await call(who.laura, 'PUT', '/agent', { enabled: true, assistantName: 'Ana', tone: 'brief', schedule: 'always', ruleChoices: { own_name: 'maybe' } })).statusCode).toBe(400)
  })

  it('suggests the sheets of the company\'s type, with their questions', async () => {
    const { suggested } = await view()
    expect(suggested.length).toBeGreaterThan(0)
    expect(suggested[0]!.questions.length).toBeGreaterThan(0)
  })

  it('says it is unavailable, without failing, when the knowledge folder has a mistake', async () => {
    const broken = await buildTestApp(t.db, { agent: { modelReady: () => Promise.resolve(false), monthlyCap: 0, knowledge: null } })
    const answer = await broken.inject({ method: 'GET', url: `/api/tenants/${a.tenantId}/agent`, headers: await bearer(who.laura) })
    expect(answer.json()).toEqual({ error: 'agent_unavailable' })
    await broken.close()
  })
})
