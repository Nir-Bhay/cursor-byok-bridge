import { create, toBinary, toJson } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { AgentClientMessageSchema, ConversationActionSchema } from '../gen/agent_v1_pb'
import {
  createEphemeralSession,
  isSessionCancelled,
  pushSessionMessage,
  waitForMessageMatching,
} from '../handlers/agent/session'
import {
  isAgentRunAbortedError,
  throwIfSessionCancelled,
  waitForExecMessageMatching,
} from '../handlers/agent/wait'

/**
 * Client interrupt (cancelAction) consumption.

 *
 * ControlledConversationActionManager.abort() will stream to the BiDi client

 * ConversationAction{cancelAction}, followed by local abort. This is the only way the server can

 * Sense the application layer signal of "it's time to stop" - if you don't consume it, the old run will run until the LLM flow ends naturally.

 *
 * Trigger scenario (3.17.19 measured reason):

 *   "new_message_submitted" submitChatMaybeAbortCurrent - Submit new message to preempt,

 *                              It is also the path taken by escalation after steer is downgraded.

 *   "user_stopped_generation" The user clicks the stop button

 */

function cancelMessage(reason: string): Record<string, unknown> {
  return { conversationAction: { cancelAction: { reason } } }
}

describe('Identification of cancelAction', () => {
  it('Set canceledReason and do not stack it into the message queue', () => {
    const session = createEphemeralSession('cancel-1')
    pushSessionMessage(session, cancelMessage('new_message_submitted'))

    expect(session.cancelledReason).toBe('new_message_submitted')
    expect(isSessionCancelled(session)).toBe(true)
    // No predicate will match it, leaving it in messages will only be permanently backlogged

    expect(session.messages).toHaveLength(0)
  })

  it('The default reason is also considered an interruption - the empty string is indistinguishable from the default in proto3', () => {
    const session = createEphemeralSession('cancel-2')
    pushSessionMessage(session, { conversationAction: { cancelAction: {} } })
    expect(isSessionCancelled(session)).toBe(true)
    expect(session.cancelledReason).toBe('cancelled')
  })

  it('reason is based on the one that arrives first. Repeated interruptions will not be covered.', () => {
    const session = createEphemeralSession('cancel-3')
    pushSessionMessage(session, cancelMessage('new_message_submitted'))
    pushSessionMessage(session, cancelMessage('user_stopped_generation'))
    expect(session.cancelledReason).toBe('new_message_submitted')
  })

  it('Ordinary conversationAction does not misjudge', () => {
    const session = createEphemeralSession('cancel-4')
    pushSessionMessage(session, {
      conversationAction: { userMessageAction: { userMessage: { text: 'hi' } } },
    })
    expect(isSessionCancelled(session)).toBe(false)
    expect(session.messages).toHaveLength(1)
  })

  it('Can still be recognized after encoding and decoding from real proto', () => {
    const msg = create(AgentClientMessageSchema, {
      message: {
        case: 'conversationAction',
        value: { action: { case: 'cancelAction', value: { reason: 'new_message_submitted' } } },
      },
    })
    const session = createEphemeralSession('cancel-5')
    pushSessionMessage(session, toJson(AgentClientMessageSchema, msg) as Record<string, unknown>)
    expect(session.cancelledReason).toBe('new_message_submitted')
  })

  it('Corresponding to the 27 bytes measured online - this message is indeed cancelAction', () => {
    // Log measurement: 78ms after steer ack, the client sends conversationAction with protoBytes=27.

    // The client submitChatMaybeAbortCurrent adjusts

    //   abort("new_message_submitted", { interruptedPendingToolCallResolutions })
    const action = create(ConversationActionSchema, {
      action: {
        case: 'cancelAction',
        value: { reason: 'new_message_submitted', interruptedPendingToolCallResolutions: {} },
      },
    })
    expect(toBinary(ConversationActionSchema, action).length).toBe(27)
  })
})

describe('Impact of interruptions on waiting tools', () => {
  it('Interrupt immediately ends waiting,No more waiting until timeout', async () => {
    const session = createEphemeralSession('cancel-6')
    const pending = waitForMessageMatching(session, msg => 'execClientMessage' in msg, 5000)

    pushSessionMessage(session, cancelMessage('user_stopped_generation'))

    expect(await pending).toBeNull()
  })

  it('The tool waits for an AgentRunAbortedError instead of continuing to run with null', async () => {
    const session = createEphemeralSession('cancel-7')
    const pending = waitForExecMessageMatching(session, 1, msg => 'execClientMessage' in msg, 5000)

    pushSessionMessage(session, cancelMessage('new_message_submitted'))

    await expect(pending).rejects.toSatisfy(isAgentRunAbortedError)
  })

  it('throwIfSessionCancelled is a no-op when not interrupted', () => {
    const session = createEphemeralSession('cancel-8')
    expect(() => throwIfSessionCancelled(session)).not.toThrow()
    pushSessionMessage(session, cancelMessage('user_stopped_generation'))
    expect(() => throwIfSessionCancelled(session)).toThrow(/user_stopped_generation/)
  })
})
