import { expect, it } from 'vitest'
import { buildShellToolResult, buildToolResultText } from '../handlers/agent/toolResults'

/**
 * Shell output truncation — align cursor-agent-exec's `co` accumulator (ao = 1e4, 5000 on either side).

 *
 * Official semantics:

 *   Merge output <= 10000 → interleaved_output full text, do not fill in the truncation field

 *   Combined output > 10000 → leave interleaved_output blank, fill in output_head/output_tail/elided_chars

 */

function shellInput() {
  return { command: 'pnpm build' }
}

it('keeps full output and omits truncation fields when combined output is within threshold', () => {
  const stdout = 'x'.repeat(4000)
  const stderr = 'y'.repeat(4000)

  const envelope = buildShellToolResult(shellInput(), { stdout, stderr, exitCode: 0 })
  const value = (envelope.result as { case: string, value: Record<string, unknown> }).value

  expect(value.output).toBe(stdout + stderr)
  expect(value.outputHead).toBeUndefined()
  expect(value.outputTail).toBeUndefined()
  expect(value.elidedChars).toBeUndefined()
})

it('emits head/tail/elided and clears interleaved output beyond threshold', () => {
  // Combine 20000 characters: head takes the first 5000 (all A), tail takes the last 5000 (all B)

  const stdout = 'A'.repeat(10000)
  const stderr = 'B'.repeat(10000)

  const envelope = buildShellToolResult(shellInput(), { stdout, stderr, exitCode: 1 })
  const value = (envelope.result as { case: string, value: Record<string, unknown> }).value

  expect((envelope.result as { case: string }).case).toBe('failure')
  expect(value.output).toBe('')
  expect(value.outputHead).toBe('A'.repeat(5000))
  expect(value.outputTail).toBe('B'.repeat(5000))
  expect(value.elidedChars).toBe(10000) // 20000 - 10000
  // stdout/stderr still retain the original text (the official upper limit of each is 1MB)

  expect(value.stdout).toBe(stdout)
  expect(value.stderr).toBe(stderr)
})

it('renders head + elision marker + tail in tool result text, preserving the tail', () => {
  const stdout = `HEAD_MARKER${'a'.repeat(9989)}`
  const stderr = `${'b'.repeat(9989)}TAIL_MARKER`

  const envelope = buildShellToolResult(shellInput(), { stdout, stderr, exitCode: 1 })
  const text = buildToolResultText('shellToolCall', envelope, shellInput())

  expect(text).toContain('HEAD_MARKER')
  // Key: The tail must be retained - simple header truncation will discard compilation/test errors

  expect(text).toContain('TAIL_MARKER')
  expect(text).toMatch(/chars elided/)
})

it('passes client-provided truncation fields through normalization', () => {
  // The client directly returns the path of the complete ShellResult (background shell / AwaitShell)

  const raw = {
    result: {
      case: 'success',
      value: {
        command: 'pnpm test',
        workingDirectory: '/repo',
        exitCode: 0,
        stdout: '',
        stderr: '',
        output: '',
        outputHead: 'CLIENT_HEAD',
        outputTail: 'CLIENT_TAIL',
        elidedChars: 4242,
      },
    },
  }

  const text = buildToolResultText('shellToolCall', raw, { command: 'pnpm test' })
  expect(text).toContain('CLIENT_HEAD')
  expect(text).toContain('CLIENT_TAIL')
  expect(text).toContain('4242 chars elided')
})
