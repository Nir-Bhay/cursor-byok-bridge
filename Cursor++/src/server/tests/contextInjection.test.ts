import { create, toJson } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { AgentClientMessageSchema } from '../gen/agent_v1_pb'
import { createEphemeralSession, pushSessionMessage, waitForMessageMatching } from '../handlers/agent/session'

/**
 * Discard of steer injection (injectContextAction).

 *
 * Starting from client 3.14.27, messages submitted during generation will first try to steer - optimistically render human bubbles,

 * Send ConversationAction{injectContextAction} and wait for the server to respond.

 *
 * We do not support run-injection, nor do we respond: the client is already aware of this - at the end of the run

 * reconcileSteerItemsWhenIdle determines serverConfirmed !== true, removes the optimistic bubble,

 * Return the message to the queue, and then tryDispatchNextQueueItem is automatically issued, and the message will not be lost.

 *
 * But this message does not match any of the waitForMessageMatching predicates and remains

 * Messages will only accumulate infinitely, so they must be discarded at the entrance.

 */

function injectMessage(injectionId: string): Record<string, unknown> {
  return {
    conversationAction: {
      injectContextAction: {
        injectionId,
        expectedRunId: 'run-1',
        userContext: { userMessage: { text: 'steered text', messageId: 'msg-1' } },
      },
    },
  }
}

describe('Processing of injectContextAction', () => {
  it('Do not enter the message queue - otherwise no one will consume it and there will be a permanent backlog.', () => {
    const session = createEphemeralSession('steer-1')
    pushSessionMessage(session, injectMessage('inj-1'))
    pushSessionMessage(session, injectMessage('inj-2'))

    expect(session.messages).toHaveLength(0)
  })

  it('Does not interfere with exec result waits on the same queue', async () => {
    const session = createEphemeralSession('steer-2')
    const pending = waitForMessageMatching(session, msg => 'execClientMessage' in msg, 1000)

    pushSessionMessage(session, injectMessage('inj-3'))
    pushSessionMessage(session, { execClientMessage: { id: 1, readResult: {} } })

    const got = await pending
    expect(got).toBeTruthy()
    expect('execClientMessage' in (got as Record<string, unknown>)).toBe(true)
  })

  it('Normal conversationAction is not affected', () => {
    const session = createEphemeralSession('steer-3')
    pushSessionMessage(session, {
      conversationAction: { userMessageAction: { userMessage: { text: 'hi' } } },
    })
    expect(session.messages).toHaveLength(1)
  })

  it('It can still be recognized after encoding and decoding from the real proto - the field names are not made up by us', () => {
    const msg = create(AgentClientMessageSchema, {
      message: {
        case: 'conversationAction',
        value: {
          action: {
            case: 'injectContextAction',
            value: { injectionId: 'inj-proto', expectedRunId: 'run-x' },
          },
        },
      },
    })
    const session = createEphemeralSession('steer-4')
    pushSessionMessage(session, toJson(AgentClientMessageSchema, msg) as Record<string, unknown>)

    expect(session.messages).toHaveLength(0)
  })
})
