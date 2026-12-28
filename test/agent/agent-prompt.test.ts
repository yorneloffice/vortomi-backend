// The agent's instructions: common sense first. A greeting is answered as a greeting, and a product
// system that cannot be read is only mentioned when the customer asks about products.
import { describe, expect, it } from 'vitest'
import { type PromptFacts, systemPrompt } from '../../src/modules/agent/agent-prompt.ts'
import { plainContent, platform } from '../helpers/platform.ts'

const facts: PromptFacts = {
  companyName: 'Agua Potable La Campiña',
  assistantName: 'Vorti',
  tone: 'friendly',
  content: plainContent,
  hours: [],
  openNow: true,
  bsPerUsd: '893.21',
}

describe('systemPrompt', () => {
  it('answers what the customer just said: a greeting gets a greeting, no unasked offers', () => {
    const prompt = systemPrompt(platform, facts)
    expect(prompt).toContain('Answer what the customer\'s latest message actually says')
    expect(prompt).toContain('do not bring up products, prices, orders or passing them to someone unless they ask')
  })

  it('short answers, except a list of products: one per line with a bullet, prices with a decimal comma', () => {
    const prompt = systemPrompt(platform, facts)
    expect(prompt).toContain('short (one or two lines)')
    expect(prompt).toContain('one product per line, as "• Name: $1,20"')
    expect(prompt).toContain('never $1.20')
  })

  it('with the product system down, only mentions it when the customer asks about products', () => {
    const down = systemPrompt(platform, { ...facts, catalogUnavailable: true })
    expect(down).toContain('Only when the customer asks about products')
    expect(down).toContain('call hand_off_to_person with reason "catalog_unavailable" right away')
    expect(down).toContain('For greetings and anything else, answer normally and do not mention it.')
    expect(systemPrompt(platform, facts)).not.toContain('cannot be read right now')
  })

  const sheet = (title: string, body: string, area: 'information' | 'sales' = 'information') => ({ area, title, summary: `Sobre ${title}.`, body })

  it('short sheets go whole; long ones only by their list, to be opened when needed', () => {
    const short = systemPrompt(platform, { ...facts, content: { ...plainContent, facts: { address: 'Av. Bolívar, Valencia', tiktok: '@agua', facebook: '' }, documents: [sheet('Garantía', 'Damos 3 meses de garantía.')] } })
    expect(short).toContain('Estamos en Av. Bolívar, Valencia. TikTok: @agua.')
    expect(short).not.toContain('Facebook')
    expect(short).toContain('[Garantía]\nDamos 3 meses de garantía.')
    expect(short).not.toContain('read_document')
    expect(short).not.toContain('has not written anything else')
    const long = systemPrompt(platform, { ...facts, content: { ...plainContent, documents: [sheet('Garantía', 'x'.repeat(3000)), sheet('Cambios', 'y'.repeat(3000))] } })
    expect(long).toContain('call read_document')
    expect(long).toContain('- 2: Cambios. Sobre Cambios.')
    expect(long).not.toContain('xxx')
  })

  it('an area a person attends: the agent is told so, and has none of its sheets', () => {
    const content = { ...plainContent, areaModes: { claims: 'answers', sales: 'hands_off' } as const, documents: [sheet('Encargos', 'Con 2 días.', 'sales'), sheet('Garantía', 'Tres meses.')] }
    const prompt = systemPrompt(platform, { ...facts, content })
    expect(prompt).toContain('reason "topic_for_team"')
    expect(prompt).toContain('availability and new orders. → a person attends it')
    expect(prompt).toContain('You do not take orders in this business')
    expect(prompt).not.toContain('Con 2 días.')
    expect(prompt).toContain('Tres meses.')
    expect(systemPrompt(platform, facts)).not.toContain('topic_for_team')
  })

  it('claims go to a person until the company says otherwise', () => {
    expect(systemPrompt(platform, { ...facts, content: { ...plainContent, areaModes: {} } })).toMatch(/Complaints.* → a person attends it/)
  })

  it('pharmacies and health businesses give no advice of their own', () => {
    for (const businessType of ['pharmacy', 'health']) {
      const prompt = systemPrompt(platform, { ...facts, content: { ...plainContent, businessType } })
      expect(prompt).toContain('never give advice from your general knowledge')
      expect(prompt).not.toContain('be genuinely helpful with general questions')
    }
    expect(systemPrompt(platform, facts)).toContain('be genuinely helpful with general questions')
  })

  it('says its name in the greeting only when the company chose so', () => {
    expect(systemPrompt(platform, { ...facts, firstReply: true })).toContain('Do not say your own name')
    expect(systemPrompt(platform, { ...facts, firstReply: true, content: { ...plainContent, ruleChoices: { own_name: 'always' } } })).toContain('te atiende Vorti')
  })
})
