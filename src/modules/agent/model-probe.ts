import type { AiFailure } from '../../db/schema/index.ts'
import type { AgentTool, ChatModel } from './chat-model.ts'
import { failureReason } from './model-call.ts'

const QUESTION = '¿Cuánto cuesta el pan canilla y hasta qué hora abren hoy?'
const SYSTEM = `You answer the WhatsApp of an invented bakery, in Spanish, in one short and warm sentence.
Opening hours: every day from 7:00 to 19:00.
You do not know any price: always look it up with find_price before answering.`

/** The price only comes from here, so the answer shows the model can also use the agent's tools. */
const findPrice: AgentTool = {
  name: 'find_price',
  description: 'The price of a product of the bakery.',
  parameters: { type: 'object', properties: { product: { type: 'string' } }, required: ['product'] },
  run: () => Promise.resolve({ product: 'Pan canilla', price: '$0.80' }),
}

/** What «Probar» shows: the answer and how long it took, or why there was none. */
export interface ProbeResult {
  question: string
  answer: string | null
  ms: number
  failure: AiFailure | null
}

/** Asks a model one question about an invented shop. Never throws: a failure is the result. */
export async function probeModel(model: ChatModel): Promise<ProbeResult> {
  const started = performance.now()
  const took = () => Math.round(performance.now() - started)
  try {
    const { text } = await model.reply({ system: SYSTEM, history: [{ from: 'customer', text: QUESTION }], tools: [findPrice] })
    return { question: QUESTION, answer: text, ms: took(), failure: null }
  } catch (error) {
    return { question: QUESTION, answer: null, ms: took(), failure: failureReason(error) }
  }
}
