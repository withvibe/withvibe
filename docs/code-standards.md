# WithVibe Code Standards

The binding conventions for all new and refactored code. CI enforces what it
can (prettier, lint); reviewers enforce the rest. These are working rules, not
theology — deviate when a rule makes a specific piece of code worse, and say
so in the PR.

## Module layering (NestJS, api)

```
src/<module>/
  <module>.controller.ts    HTTP edge only: validate (zod DTO) → call service → return response DTO
  dto/                      zod schemas + inferred types. The ONLY place request/response shapes live
  <module>.service.ts       use-case orchestration. Thin: fetch → delegate to domain → persist
  domain/ (or *.ts files)   pure functions and small classes. No IO, no Nest, no prisma — unit-testable
  <module>.repository.ts    OPTIONAL — only when an aggregate's queries are reused or need a test double
```

- **Controllers never contain logic.** Parse, authorize, delegate, map. Nothing else.
- **Domain code is pure.** `cloud/billing/admission/env-usage.ts` is the reference example:
  pure functions, explicit state machine, policy documented in JSDoc.
- **Services own IO orchestration** and stay under ~400 lines / one responsibility.
  A service that needs "and" to describe itself gets split (see ManagedAdmissionService → admission/).
- **Repositories are earned, not default.** One adapter = hypothetical seam. Introduce one when
  a second consumer or a test double actually exists.

## DTOs and validation (zod)

- Every mutating endpoint takes a zod-validated DTO via `ZodValidationPipe`. No `@Body() body: { x?: unknown }`.
- Schemas live in `dto/`, export both schema and type: `export type CreateEnvDto = z.infer<typeof createEnvSchema>`.
- Normalization belongs in the schema (`.trim()`, `.transform()`), not in the service.
- Response shapes are explicit DTOs or `select` projections — never a raw Prisma row with secrets on it.
  Columns like `githubToken`, `anthropicApiKey`, `value` must be stripped by construction, not by habit.

## Control flow

- **Guard clauses over else.** Handle the edge case and `return`/`continue`; keep the happy path flat.
  Symmetric two-liner if/else is fine; nesting past two levels is not.
- **Named predicates.** Any condition with 3+ clauses becomes a function whose name states the policy
  (`subscriptionMatchesContract`, `pricedReservationFor`). Prefer returning the useful value over a boolean.
- **Explicit state machines.** Status derivation is a decision-ladder function with a union return type
  (`deriveEnvState`), never a chained ternary.

## Dependency injection

- Constructor injection only. `new SomeService(...)` inside an `@Injectable` is a defect
  unless it builds a private, stateless internal module of this class.
- No `process.env` reads inside methods. Read env at composition time (module/config class) or
  through an injected accessor, so tests never mutate the global environment.

## Errors

- Never swallow: every `catch` either rethrows, maps to a typed error, or logs **with the error object**
  (`logger.error(msg, err.stack)`). A bare `catch { log("failed") }` is a defect.
- Domain failures are typed (`class ReconcileIssue extends Error` + code), mapped to HTTP at the edge.
- Fail closed: ambiguous external state becomes "unknown"/refusal, never a guessed success.

## Style

- prettier (`.prettierrc.json`, printWidth 120) — enforced in CI. One statement per line.
- Comments explain **why** and the invariant, not what the line does. Keep the existing
  concurrency/rationale comments — they are part of the contract.
- **Meaningful names.** Variables are named for what they hold, not abbreviated
  (`workspace`, not `ws`; `result`, not `r`; `assetPath`, not `p`). Single letters are
  acceptable only for one-line lambda parameters where the type is obvious (`rows.map((row) => ...)`
  is still better). The name should make the comment unnecessary.
- Magic strings/numbers get named constants when used more than once or when non-obvious (`5_000` → `TICK_INTERVAL_MS`).
- **No string literals in logic.** Domain values are never spelled inline (`mode === "LOCAL"`,
  `mode?: "LOCAL" | "S3"`). Use the enum/const object as the single source of truth:
  - If Prisma already defines the enum, **import it** (`import { StorageMode } from "@withvibe/db"`) —
    re-spelling it as a string union is a defect (the two drift silently).
  - Otherwise declare a const object + derived type at the top of the file/module:
    `const Mode = { Local: "LOCAL", S3: "S3" } as const; type Mode = (typeof Mode)[keyof typeof Mode]`.
  - Literals are fine only as the _definition site_ of such a constant, in zod `z.enum([...])`
    built from it, or in user-facing message text.

## Verification

- Every behavior-bearing module has a `*.check.ts` runnable without network/DB (fixtures/fakes),
  wired into `package.json` as `check:<name>`. Refactors must pass existing checks unchanged —
  the check is the behavior lock.
- New seams get two adapters or stay internal.

## Reference implementations

- Facade over focused modules: `cloud/billing/managed-admission.service.ts` + `admission/`
- Pure domain + state machine: `cloud/billing/admission/env-usage.ts`
- Ports & adapters: `cloud/billing/stripe/stripe-reconciliation.ts` (+ `-postgres` adapter)
- DTO + pipe exemplar: `workspaces/dto/` (secrets endpoints)
