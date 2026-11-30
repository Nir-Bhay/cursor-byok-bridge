import { afterEach, describe, expect, it } from 'vitest'
import { getCloneLineage, registerCloneLineage, resetCloneRegistryForTests } from '../handlers/agent/cloneRegistry'

describe('cloneRegistry — Fork Chat Bloodline Registration', () => {
  afterEach(() => {
    resetCloneRegistryForTests()
  })

  it('After registering, you can check the blood relationship by pressing newConversationId.', () => {
    registerCloneLineage('new-conv', { sourceConversationId: 'src-conv', sourceRequestId: 'req-7' })
    expect(getCloneLineage('new-conv')).toEqual({ sourceConversationId: 'src-conv', sourceRequestId: 'req-7' })
  })

  it('Unregistered conversations return undefined', () => {
    expect(getCloneLineage('unknown')).toBeUndefined()
  })

  it('Empty newConversationId is not written (to defend against NotifyConversationClone missing fields)', () => {
    registerCloneLineage('', { sourceConversationId: 'src', sourceRequestId: 'r' })
    expect(getCloneLineage('')).toBeUndefined()
  })

  it('If you register repeatedly with newConversationId, the last time will prevail.', () => {
    registerCloneLineage('c1', { sourceConversationId: 'a', sourceRequestId: 'r1' })
    registerCloneLineage('c1', { sourceConversationId: 'b', sourceRequestId: 'r2' })
    expect(getCloneLineage('c1')).toEqual({ sourceConversationId: 'b', sourceRequestId: 'r2' })
  })
})
