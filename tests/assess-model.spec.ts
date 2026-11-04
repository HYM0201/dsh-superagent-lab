/** The judgement call that decides an Eval when the main Session does not answer its card. */
import { expect, it } from 'vitest'
import { assessPrompt, parseAssessment } from '../src/app/assess-model.ts'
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