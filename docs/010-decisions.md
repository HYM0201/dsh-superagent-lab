# Decisions that are not going to change

Three questions come back often enough to be answered once, here, with the reason each answer is what it is. A decision
that a later person cannot re-derive from the code is the one that gets undone by accident.

## 1. A Ticket does not split into a tree of Tickets

A Ticket is one request, one worker, one Session, one ending. Work that needs several steps in an order is written into
the Ticket's own instructions and carried out by one worker.

In plan mode the same Ticket instead runs several Assignments at once, each in its own Session. That is still one Ticket
with one ending, not a tree of child Tickets: `accept` remains the only operation that creates a Mandate, and the items
share the Ticket's scope rather than getting mandates of their own.

A dependency graph — a parent that spawns children, waits for the parallel ones, then runs the ones that depend on them —
needs four things this design does not have: a child object with its own mandate, a scheduler that holds a child until
its parents end, a rule for what a parent reports when one child fails, and a way to raise the parent's cap when children
spend its attempts. Each of those changes what `accept` means, and `accept` is the only operation that creates a Mandate
(`docs/002-authorization.md`). Doing it for one request that could have been a longer instruction is a poor trade.

Revisit when a real request arrives that cannot be written as one instruction — a release that must build, then test,
then publish, each long enough that a single Session would run out of context.

## 2. `gh` and the blocked-command list stay host-wide

`PATH` belongs to the host process, so every shell in every Session resolves the same `worker-bin` shims. Two
consequences are accepted rather than fixed:

- A person running `gh` in the DSH window reaches the agent's GitHub account. They are told to call the CLI by absolute
  path (`E:\Tools\GitHubCLI\bin\gh.exe`) when that matters.
- A command named in `blockedCommands` is refused in the person's own shell too.

The narrow fix exists only for what can be decided per shell: the git configuration, which the `git` shim applies by
`DSH_SESSION_ID` (`docs/pitfalls.md` §41). `gh` cannot follow it, because the same person and the same worker would both
want a working `gh`, and the split that matters is the account, not the shell. Splitting the account means a second
`gh auth login` and a second `GH_CONFIG_DIR`; the two hosts files on this machine both name the agent account today, so
the split would produce "the same account" or "not logged in", not two identities.

## 3. The usage view counts time and outcomes, and reports tokens only when it can read them

The store keeps Mandates, assignments and reports; it does not keep token counts, and it should not start: a count kept
in the store can disagree with the model provider's bill and would then be trusted anyway.

What it does keep is what each Assignment measured, taken off DSH's `tokenUsage` projection rather than off the Session
log by hand. That projection folds the whole durable log into a running total, so the only honest reading of "what this
launch cost" is the difference between the total when the launch started and the total when it ended. An Assignment that
resumed a Session therefore counts only what the resume added, and one whose Session was rebuilt from nothing reports that
the total went backwards instead of a negative cost. The reading lives in `src/app/tokens.ts` and is written by the
Executor, not by the Engine: it is the Executor's observation of its own worker, not part of what an Assignment does.

Two limits are part of the design, not gaps to be filled later:

- **Only the worker is counted.** The main Session's assessments and the direct fallback judgement are model calls outside
  the worker, and they are not in these numbers; the view says so in its `note` rather than estimating them.
- **No price.** Tokens are what the provider reported, and no price is attached to them anywhere. A cost estimated here
  would be a number nobody could check against a bill.

Where a value could not be read - no projection, or a Session replaced mid-launch - the Assignment carries no number at
all, and the view leaves it out of the token columns instead of counting it as zero. A cost nobody measured is not a cost
of zero.

## 4. A finished Ticket's result waits for the person's next message, on purpose

The reply is written into the bound Session with `{ inject }`, which appends to the conversation without starting a turn.
A Session that is idle therefore shows the result only when the person next speaks in it; the observed delay on this
machine reached twenty minutes.

The alternative is `queue` (`agent.followup`), which wakes the Session and costs one model call per Ticket. Judged on
2026-11-05: not worth it. The Ticket has already run and its product is on disk and in the outbox; the person can also
read the panel. Paying a model call per Ticket to move a line of text from a queue into a transcript is the wrong trade,
and it is the same call that made the "three 已转交" problem possible (`docs/pitfalls.md` §47).

If it ever becomes a real complaint, the shape of the fix is known: wake once per Ticket, on `reply` only, and never on
`acknowledgement` or `notice`.
