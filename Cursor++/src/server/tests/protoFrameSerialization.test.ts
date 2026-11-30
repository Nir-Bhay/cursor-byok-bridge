import { toBinary } from '@bufbuild/protobuf'
/**
 * Proto frame construction regression testing

 *
 * There is no need to do additional toBinary pre-verification in the production path; the test only covers the final keyframe

 * protobuf binary serialization security, and MCP image bytes normalization.

 */
import { describe, expect, it } from 'vitest'
import { AgentServerMessageSchema } from '../gen/agent_v1_pb'
import { toProtoValueMap } from '../handlers/agent/protoValue'
import { execMessage, toolCallCompleted, toolCallStarted } from '../handlers/agent/stream'
import { buildFileExecToolResult } from '../handlers/agent/toolkit/results/fileToolResults'
import { normalizeImageData } from '../handlers/agent/toolkit/results/mcpToolResults'

describe('Key AgentServerMessage frames can be serialized toBinary normally', () => {
  it('toolCallStarted: readToolCall frame safe', () => {
    const frame = toolCallStarted('call-1', 'readToolCall', { path: '/test.ts' }, 'model-1')
    expect(frame).toBeDefined()
    expect(() => toBinary(AgentServerMessageSchema, frame)).not.toThrow()
  })

  it('toolCallStarted: shellToolCall frame safety', () => {
    const frame = toolCallStarted('call-2', 'shellToolCall', {
      command: 'ls -la',
      workingDirectory: '/tmp',
    }, 'model-1')
    expect(frame).toBeDefined()
    expect(() => toBinary(AgentServerMessageSchema, frame)).not.toThrow()
  })

  it('toolCallCompleted: readToolCall with success result frame safety', () => {
    const frame = toolCallCompleted(
      'call-1',
      'readToolCall',
      { path: '/test.ts' },
      { result: { case: 'success', value: { content: 'file content' } } },
      'model-1',
    )
    expect(() => toBinary(AgentServerMessageSchema, frame)).not.toThrow()
  })

  it('toolCallCompleted: readToolCall with binary data (image) result frame safe', () => {
    const fakeImageBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    const frame = toolCallCompleted(
      'call-img',
      'readToolCall',
      { path: '/test.png' },
      {
        result: {
          case: 'success',
          value: {
            path: '/test.png',
            totalLines: 0,
            fileSize: 8,
            output: { case: 'data', value: fakeImageBytes },
          },
        },
      },
      'model-1',
    )
    expect(() => toBinary(AgentServerMessageSchema, frame)).not.toThrow()
  })

  it('toolCallCompleted: readToolCall with dataBlobId result frame safe', () => {
    const blobId = new Uint8Array([0x01, 0x02, 0x03])
    const frame = toolCallCompleted(
      'call-blob',
      'readToolCall',
      { path: '/test.png' },
      {
        result: {
          case: 'success',
          value: {
            path: '/test.png',
            totalLines: 0,
            fileSize: 1024,
            output: { case: 'dataBlobId', value: blobId },
          },
        },
      },
      'model-1',
    )
    expect(() => toBinary(AgentServerMessageSchema, frame)).not.toThrow()
  })

  it('toolCallCompleted: readToolCall with error result frame safety', () => {
    const frame = toolCallCompleted(
      'call-1',
      'readToolCall',
      { path: '/nonexist' },
      { result: { case: 'error', value: { message: 'file not found' } } },
      'model-1',
    )
    expect(() => toBinary(AgentServerMessageSchema, frame)).not.toThrow()
  })

  it('execMessage: readArgs frame safe', () => {
    const frame = execMessage(1, 'exec-1', 'readArgs', { path: '/test.ts' })
    expect(() => toBinary(AgentServerMessageSchema, frame)).not.toThrow()
  })

  it('execMessage: mcpArgs frame safe (correctly constructed MCP args)', () => {
    const frame = execMessage(1, 'exec-mcp', 'mcpArgs', {
      name: 'browser_navigate',
      args: toProtoValueMap({ url: 'https://example.com' }),
      toolCallId: 'call-1',
      providerIdentifier: 'cursor-ide-browser',
      toolName: 'browser_navigate',
    })
    expect(() => toBinary(AgentServerMessageSchema, frame)).not.toThrow()
  })

  it('toolCallCompleted: mcpToolCall with text content frame safe', () => {
    const frame = toolCallCompleted(
      'call-mcp',
      'mcpToolCall',
      { name: 'test', args: {}, toolCallId: 'c', providerIdentifier: 'p', toolName: 't' },
      {
        result: {
          case: 'success',
          value: {
            content: [{
              content: { case: 'text', value: { text: 'hello world' } },
            }],
          },
        },
      },
      'model-1',
    )
    expect(() => toBinary(AgentServerMessageSchema, frame)).not.toThrow()
  })
})

describe('readToolCall binary data — toJson() base64 string secure encoding', () => {
  it('buildFileExecToolResult handles base64 data (toJson output) → toBinary safe', () => {
    //
    const pngHeader = Buffer.from([0x89, 0x50, 0x4E, 0x47]).toString('base64')
    const envelope = buildFileExecToolResult('readToolCall', {
      readResult: {
        success: {
          path: '/test.png',
          totalLines: 0,
          fileSize: 4,
          data: pngHeader, // toJson() will convert bytes to base64 string
        },
      },
    }, { path: '/test.png' })
    expect(envelope).not.toBeNull()
    const frame = toolCallCompleted('call-b64', 'readToolCall', { path: '/test.png' }, envelope, 'model-1')
    expect(() => toBinary(AgentServerMessageSchema, frame)).not.toThrow()
  })

  it('buildFileExecToolResult handle dataBlobId → toBinary safe', () => {
    //
    const blobId = Buffer.from('blob-123').toString('base64')
    const envelope = buildFileExecToolResult('readToolCall', {
      readResult: {
        success: {
          path: '/test.png',
          totalLines: 0,
          fileSize: 1024,
          dataBlobId: blobId,
        },
      },
    }, { path: '/test.png' })
    expect(envelope).not.toBeNull()
    const output = (envelope as any).result.value.output
    expect(output.case).toBe('dataBlobId')
    expect(output.value).toBeInstanceOf(Uint8Array)
  })
})

describe('normalizeImageData — MCP image bytes conversion', () => {
  it('normalizeImageData convert base64 string to Uint8Array', () => {
    const result = normalizeImageData('aGVsbG8=') // "hello" base64
    expect(result).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(result).toString('utf-8')).toBe('hello')
  })

  it('normalizeImageData returns an empty Uint8Array for undefined (no crash)', () => {
    const result = normalizeImageData(undefined)
    expect(result).toBeInstanceOf(Uint8Array)
    expect(result.length).toBe(0)
  })

  it('normalizeImageData returns an empty Uint8Array for null (no crash)', () => {
    const result = normalizeImageData(null)
    expect(result).toBeInstanceOf(Uint8Array)
    expect(result.length).toBe(0)
  })

  it('normalizeImageData returns Uint8Array unchanged', () => {
    const input = new Uint8Array([1, 2, 3])
    const result = normalizeImageData(input)
    expect(result).toBe(input)
  })

  it('normalizeImageData converts Buffer to Uint8Array', () => {
    const input = Buffer.from('test')
    const result = normalizeImageData(input)
    expect(result).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(result).toString()).toBe('test')
  })
})
