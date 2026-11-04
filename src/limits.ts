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
  schedulePrompt: 2000,
  scheduleEntries: 20,
} as const
