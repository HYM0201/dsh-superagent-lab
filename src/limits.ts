/** Validation bounds shared between host schemas and management panel forms. */
export const LIMITS = {
  ruleName: 100,
  ruleInstruction: 2000,
  evalTimeoutSeconds: { min: 30, max: 600 },
  maxWorkers: { min: 1, max: 16 },
  prepareCommand: 4000,
  // Enough to name a first choice, a cross-provider equivalent, and a second provider's version of the same model,
  // which is what a route needs to survive a channel change without editing it.
  routeCandidates: 6,
  promptMaxChars: { min: 1000, max: 1_000_000 },
  admissionContextMaxPages: { min: 1, max: 100 },
  admissionContextTimeoutMs: { min: 1, max: 90_000 },
  // A scheduled request is a sentence a person would have typed, so it shares the rule instruction's room.
  // A plan is a handful of sub-tasks, not a project schedule: past six items the summary a person reads is longer than
  // the work it describes, and each one costs a worker slot.
  planSubtasks: { min: 1, max: 12 },
  planTimeoutSeconds: { min: 60, max: 24 * 3600 },
  schedulePrompt: 2000,
  scheduleEntries: 20,
} as const
