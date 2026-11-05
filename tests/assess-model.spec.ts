/** The judgement call that decides an Eval when the main Session does not answer its card. */
import { expect, it } from 'vitest'
import { askAssessment, assessPrompt, parseAssessment } from '../src/app/assess-model.ts'
import type { Candidate } from '../src/core/index.ts'

const rules = [
  { id: 'task', name: 'General task', instruction: 'A request to change something, with a clear target.' },
  { id: 'maintenance', name: 'Maintenance', instruction: 'A small fix to existing content.' },
]

const candidate = {
  evalId: 'e1', strength: 'inferred', policyVersion: 'v1', thread: { key: 'chat:1', meta: {} },
  triggers: [{ id: 't1', source: 'chat', threads: [{ source: 'chat', id: '1' }], actor: { source: 'chat', id: 'a' }, human: true,
    at: '2026-09-09T00:00:00Z', text: '在 H:\\study 建 ok.txt', meta: {} }],
  tickets: [{ title: '在 H:\\study 建 ok.txt' }],
} as unknown as Candidate

it('asks with the instructions, every enabled rule and the message itself', () => {
  const prompt = assessPrompt(rules, candidate)
  expect(prompt).toContain('You are the assessor')
  expect(prompt).toContain('task (General task): A request to change something, with a clear target.')
  expect(prompt).toContain('maintenance (Maintenance): A small fix to existing content.')
  expect(prompt).toContain('在 H:\\study 建 ok.txt')
  expect(prompt).toContain('Tickets already opened on this thread')
  expect(prompt.trimEnd().endsWith('Answer with the JSON object described above, and nothing else.')).toBe(true)
})

it('names a disabled rule nowhere, and says so when none is enabled', () => {
  const prompt = assessPrompt([], candidate)
  expect(prompt).toContain('## Enabled rules\n- none')
})

it('reads the answer out of a code fence, and out of an answer with a sentence around it', () => {
  const answer = JSON.stringify({ decision: 'ignore', rule_assessments: [{ rule_id: 'task', matched: false, reason: 'chat' }],
    direction: { implementation_requested: false, target_basis: 'undetermined', requires_design_decision: false, evidence: 'chat' },
    title: 'nothing', scope: 'none', reason: 'plain chat' })
  expect(parseAssessment('```json\n' + answer + '\n```').decision).toBe('ignore')
  expect(parseAssessment('Here it is:\n' + answer + '\nThat is all.').decision).toBe('ignore')
})

it('refuses an answer with no object, and one the schema rejects', () => {
  expect(() => parseAssessment('I cannot judge this.')).toThrow('no JSON object')
  // A decision with no direction is not an assessment the host can act on.
  expect(() => parseAssessment('{"decision":"ignore","rule_assessments":[],"title":"t","scope":"s","reason":"r"}')).toThrow()
})
const verdict = {
  decision: 'accept',
  rule_assessments: [{ rule_id: 'task', matched: true, reason: 'names a file to create' },
    { rule_id: 'maintenance', matched: false, reason: 'not a fix' }],
  direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'the path and the content' },
  title: 'Create ok.txt', scope: 'Create H:\\study\\ok.txt', worktree_name: 'create-ok-txt',
  task_kind: 'ops', intent_evidence: '在 H:\\study 建 ok.txt', acknowledgement: '收到：会在 H:\\study 建 ok.txt。', reason: 'A clear request',
}

it('asks again when the first answer is prose, and reads the second one', async () => {
  const asked: string[] = []
  const ask = async (prompt: string): Promise<string> => {
    asked.push(prompt)
    return asked.length === 1 ? 'This looks like a clear request to me.' : JSON.stringify(verdict)
  }
  const result = await askAssessment(ask, rules, candidate, new AbortController().signal)
  expect(result.decision).toBe('accept')
  expect(asked).toHaveLength(2)
  expect(asked[1]).toContain('Return the JSON object and nothing else.')
})

it('gives up after the second answer, so a model that never answers costs two calls and no verdict', async () => {
  let calls = 0
  const ask = async (): Promise<string> => {
    calls += 1
    return 'still prose'
  }
  await expect(askAssessment(ask, rules, candidate, new AbortController().signal)).rejects.toThrow('no JSON object')
  expect(calls).toBe(2)
})
it('does not ask a second time when the first call itself failed, because the deadline is the thing that ran out', async () => {
  let calls = 0
  const ask = async (): Promise<string> => {
    calls += 1
    throw new Error('This operation was aborted')
  }
  await expect(askAssessment(ask, rules, candidate, new AbortController().signal)).rejects.toThrow('aborted')
  expect(calls).toBe(1)
})
