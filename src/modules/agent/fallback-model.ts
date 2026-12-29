import type { ChatModel, ChatReply, ChatRequest, FailedModel } from './chat-model.ts'

export type { FailedModel } from './chat-model.ts'

/** A model and the name it is chosen by, to tell which one failed. */
export interface NamedModel {
  name: string
  model: ChatModel
}

/** Every model was tried and none answered. */
export class NoModelAnsweredError extends AggregateError {
  constructor(readonly failed: readonly FailedModel[]) {
    super(
      failed.map(({ error }) => error),
      failed.length ? `No model could answer: ${failed.map(({ name, error }) => `${name} (${error instanceof Error ? error.message : String(error)})`).join('; ')}` : 'No model is on',
    )
    this.name = 'NoModelAnsweredError'
  }
}

/**
 * Several models as one: the first answers, and only when it fails (down, out of credit, too slow,
 * stuck) the next one answers the same message from the start. It covers a model that does not
 * answer, never one that answers wrong. What a failed one already did is not done twice: an order
 * is saved once per answer (agent-tools.ts) and once per customer message (OrderService).
 */
export class FallbackModel implements ChatModel {
  constructor(private readonly models: readonly NamedModel[]) {}

  async reply(request: ChatRequest): Promise<ChatReply> {
    const failed: FailedModel[] = []
    for (const { name, model } of this.models) {
      try {
        const reply = await model.reply(request)
        return failed.length ? { ...reply, failedBefore: failed } : reply
      } catch (error) {
        failed.push({ name, error })
      }
    }
    throw new NoModelAnsweredError(failed)
  }
}
