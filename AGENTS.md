# AGENTS.md — Mandatory Engineering Rules for LiquidationPort

## 1. Project Context

This repository contains LiquidationPort, a production-oriented liquidation platform.

- Frontend: Next.js App Router (16.2.0), Tailwind CSS, TypeScript
- Backend: NestJS (v11) in `apps/api`
- Database: Supabase PostgreSQL
- ORM: Prisma ORM connected to Supabase
- Architecture: Modular monolith within a monorepo
- Authentication: Supabase Auth with backend authorization and isolated dual-cookie sessions
- Core Philosophy: **Zero Trust**. Never trust the client. Assume the frontend is compromised. Secure by default.

Before changing anything, inspect the actual repository, installed dependencies, existing conventions, database schema, and relevant code.

Do not assume that previous implementations, generated code, UI labels, or task descriptions accurately represent the current codebase.

---

## 2. Non-Negotiable Rules

### Rule A: Inspect before implementing

Before editing a file:

1. Read the relevant source code.
2. Trace the function's callers and dependencies.
3. Inspect related models, DTOs, database queries, and services.
4. Verify how the feature currently works.
5. Identify the root cause of the problem.
6. Choose the smallest complete fix.

Do not edit code based solely on an error message or guessed implementation.

### Rule B: Never invent database fields

Before accessing a database property:

- Verify the property in the actual Prisma schema (`apps/api/prisma/schema.prisma`) or database model.
- Inspect the query's `select` and `include` clauses.
- Verify the inferred return type.
- Follow relations to identify the correct source of the data.
- Confirm the field's nullability and type.

For example, if an order query returns `order.user.email`, do not assume that `order.customerEmail` exists.

If the query does not select a required relation, update the query appropriately. If the required field does not exist in the schema, determine whether a schema change is genuinely necessary.

Never invent properties to make a feature appear implemented.

### Rule C: No unsafe TypeScript shortcuts

Never introduce the following to silence compiler errors:

- `any`
- `as any`
- Unnecessary type assertions
- `@ts-ignore`
- Unnecessary `@ts-expect-error`
- `@ts-nocheck`
- Non-null assertions used to bypass proper validation
- Broad optional properties added only to suppress errors

Use proper types, runtime validation, type narrowing, and the actual inferred types.

Do not weaken `strict`, `noImplicitAny`, ESLint rules, or other compiler settings to make a task pass.

### Rule D: Preserve existing behavior

Before modifying a feature, identify the behavior that must remain intact.

Avoid unrelated refactoring, unnecessary dependencies, duplicated business logic, and architectural changes outside the task's scope.

Never remove validation, authorization, error handling, or tests simply because they make implementation more difficult.

### Rule E: Protect production data

Never run destructive database operations or apply risky production migrations without explicit authorization.

Preserve existing records, relationships, indexes, constraints, and database permissions unless a justified change requires otherwise.

Use reviewed, version-controlled migrations for schema changes.

### Rule F: Security must be enforced server-side

Never rely exclusively on frontend state, hidden buttons, route redirects, or client-side role checks for authorization.

Validate identity, permissions, ownership, and input on the backend. Never trust client-submitted prices, discounts, roles, or payment status.

Never expose secrets, service-role keys, refresh tokens, or sensitive internal errors.

---

## 3. Database and ORM Rules

Whenever modifying database-backed code:

1. Inspect the schema (`apps/api/prisma/schema.prisma`) and relevant migrations.
2. Inspect the actual query and generated types.
3. Confirm all required fields are selected.
4. Confirm relation cardinality and nullability.
5. Validate external inputs at runtime using `class-validator` DTOs.
6. Handle database failures explicitly with `try / catch (error: unknown)`.
7. Preserve transaction and consistency requirements: use `prisma.$transaction` for all multi-step state mutations (orders, inventory, payment status).
8. Snapshot values: Always snapshot product prices, titles, shipping snapshots, and contact details into order items or payloads at the time of creation.
9. Regenerate Prisma Client when schema changes require it using `npx prisma generate --schema=apps/api/prisma/schema.prisma`.
10. Run the relevant type checks and database-related tests before reporting completion.

Do not duplicate database models in manually maintained interfaces when generated types or existing shared types are appropriate.

Do not assume that a successful TypeScript compilation proves that database permissions, RLS policies, or business rules are correct.

---

## 4. Mandatory Validation Before Completion

A task is not complete merely because the code has been edited.

After implementing a change:

1. **Backend TypeScript Check:** Run `npm run typecheck:api` (or `npx tsc --noEmit` in `apps/api`).
2. **Frontend TypeScript Check:** Run `npm run typecheck:web` (or `npx tsc --noEmit` in `apps/web`).
3. **Monorepo Lint Checks:** Run `npm run lint`.
4. **Targeted Automated Tests:** Run `npm run test` (or `npm test` in `apps/api`).
5. **Unified Monorepo Verification:** Run `npm run verify` to execute typechecks, linters, and test suites in a single command.
6. **Production Build:** Run `npm run build` when practical and supported.
7. **Diff Inspection:** Review the final diff for unrelated changes, unsafe types (`any`), suppressed errors, and accidental security regressions.

Use the actual package scripts defined in the repository. Do not invent command names or claim a check passed without executing it.

If a check fails:
- Read the full error.
- Find the root cause.
- Fix the underlying problem.
- Rerun the failed check.
- Continue until it passes or a genuine blocker is documented.

If a check cannot run because of missing credentials, infrastructure, or dependencies, report the blocker accurately.

Never declare success based on an incomplete validation run.

---

## 5. Error-Driven Workflow

For every reported error:

1. Identify the exact failing expression.
2. Determine why it fails.
3. Trace the relevant data flow and dependencies.
4. Inspect existing types and contracts.
5. Fix the root cause.
6. Check adjacent code for the same underlying mistake.
7. Run the appropriate verification commands.
8. Report the result.

Do not apply repeated speculative fixes to the same problem.
Do not fix one compiler error by introducing a new error elsewhere.

---

## 6. Email, Orders, and Background Jobs

For order processing, outbox tasks, and email delivery:

- Use the actual persisted order model and related tables (`orders`, `order_items`, `users`, `payments`, `outbox_events`).
- Load all required relations explicitly (`include: { items: true, user: true, payment: true }`).
- Calculate monetary values using authoritative server-side data and preserve decimal precision.
- Keep order persistence independent of email-provider availability (use transactional outbox pattern via `outbox_events`).
- Preserve retry and idempotency behavior.
- Avoid duplicate orders or uncontrolled duplicate emails.
- Distinguish queued, accepted, delivered, and failed email states.
- Do not report an order or email as successful without the appropriate evidence.

---

## 7. Repository Instructions and Scope

Before starting a task, check the existing `AGENTS.md` files and any supported agent-specific instructions.

Follow the instructions applicable to the files being changed. Avoid creating conflicting or duplicate rule files.

Do not overwrite existing project instructions without reviewing and preserving their useful content.

---

## 8. Final Response Requirements

For every completed coding task, report:

- **Root cause:** Technical explanation of why the issue occurred.
- **Files changed:** List of files modified or created with clickable markdown links.
- **Important implementation decisions:** Key architectural choices, security considerations, or design trade-offs.
- **Database migrations or configuration changes:** Any schema or env variable updates.
- **Tests and commands actually executed:** Specific npm scripts and CLI commands run.
- **Actual pass/fail results:** Concrete output proving compilation and test suites passed.
- **Remaining issues or unverified behavior:** Honest disclosure of any edge cases not yet covered.

Be explicit about what was verified and what was not.
Never claim a bug is fixed merely because the code looks correct.

---

## 9. Final Principle

**Correctness is more important than implementation speed.**

Inspect first. Verify assumptions. Make the smallest complete change. Validate the result. Report evidence.

If a required detail cannot be established from the codebase, ask for clarification or report the uncertainty rather than inventing an implementation.

---

## 10. Strict Task Workflow Checklist

Follow this workflow for every single task:

```text
1. INSPECT
   ├── Read relevant source files and callers
   ├── Inspect Prisma schema & generated types (schema.prisma)
   └── Verify actual runtime behavior & DTO contracts

2. DIAGNOSE
   ├── Find exact root cause
   └── Plan smallest complete fix preserving existing behavior

3. IMPLEMENT
   ├── Apply zero-trust security & server-side authorization
   ├── Never introduce `any`, `as any`, or `@ts-ignore`
   └── Type all caught errors as `catch (error: unknown)`

4. VERIFY (MANDATORY)
   ├── npm run typecheck (Backend & Frontend)
   ├── npm run lint (No ESLint errors)
   ├── npm run test (All automated test suites pass)
   └── git diff (Review for any stray edits or `any`)

5. REPORT
   ├── Report root cause, files changed, and commands executed with actual pass outputs
```

---

## 11. Automated Verification Commands & CI Pipeline

The repository provides automated verification scripts to ensure code quality:

| Command | Purpose | Location |
| :--- | :--- | :--- |
| `npm run typecheck` | Validates TypeScript in both `apps/api` and `apps/web` | Monorepo root |
| `npm run typecheck:api` | Runs `tsc --noEmit` on NestJS backend | `apps/api` |
| `npm run typecheck:web` | Runs `tsc --noEmit` on Next.js frontend | `apps/web` |
| `npm run lint` | Runs ESLint across all workspaces | Monorepo root |
| `npm run test` | Runs the automated test suite (69+ unit & integration tests) | Monorepo root (`apps/api`) |
| `npm run verify` | Full pipeline: typecheck + lint + test | Monorepo root |
| `npm run build` | Builds Prisma, NestJS API, and Next.js Web | Monorepo root |

### Continuous Integration (CI)
GitHub Actions workflow configured at [`.github/workflows/ci.yml`](file:///.github/workflows/ci.yml):
- Automatically triggers on `push` and `pull_request` to `main` and `master`.
- Enforces `npm run typecheck`, `npm run lint`, `npm run test`, and `npm run build` before merging.

---

## 12. Hybrid Architecture Principles (Supabase + NestJS)

### Supabase vs NestJS Responsibilities

**Supabase Handles:**
- ✅ Authentication (sign-up, login, password reset, session tokens)
- ✅ PostgreSQL database hosting & raw connection pooling
- ✅ Row Level Security (RLS) policies for direct client access
- ✅ File storage (product images, media via Storage buckets)
- ✅ Real-time subscriptions (realtime events and broadcasts)

**NestJS Handles (`apps/api`):**
- ✅ Complex transactional business logic (order creation, inventory reservations)
- ✅ Payment processing (Stripe integration, manual payments, webhook verification)
- ✅ Price calculations and snapshotting (NEVER trust frontend prices)
- ✅ Order status history & audit logging
- ✅ Transactional Outbox processor for async tasks & email notifications
- ✅ Rate limiting, security headers (Helmet), and server-side authorization guards

### Dual-Cookie Authentication Session Isolation
- **Buyer Sessions:** Stored in `sb-buyer-auth-token` (HttpOnly cookie). Restricted to customer-facing storefront routes.
- **Admin Sessions:** Stored in `sb-admin-auth-token` (HttpOnly cookie). Dedicated to `/admin` routes.
- **Boundary Guard:** Storefront navigation and customer auth guards explicitly reject administrator accounts from masquerading as customers, and admin routes strictly enforce `RolesGuard('admin')` against database-verified records.

---

## 13. Project Coding Rules

### 1. Tailwind CSS Best Practices
- **Use Canonical Utility Scale:** Avoid arbitrary values like `-[70px]`, `-[300px]`, or `-[190px]`. Check the configuration scale or compute spacing based on standard steps (e.g., use `max-w-17.5`, `w-75`, `min-h-48`).
- **No Layout Conflicts:** Do not assign conflicting display utilities to the same element (never combine `block` and `flex` on the same element).

### 2. TypeScript & Code Hygiene
- **Never use `any`:** Never introduce `any` or `as any`.
- **No ts-ignore:** Never use `@ts-ignore`. Never use `@ts-expect-error` unless explicitly justified.
- **Type Safety:** Prefer exact types, unions, generics, DTOs, Prisma-generated types, or `unknown`.
- **External Data:** Never guess the shape of external data. Inspect the source/type definition before choosing a type.
- **No Unused Variables:** Always ensure all assigned variables, parameters, and imports are actively used.

### 3. Error Handling
- Always type caught errors as `unknown`:
  ```typescript
  catch (error: unknown)
  ```
- **Handling & Logging:** If an error is caught in a `catch` block, make sure to log it or handle it. If it must be intentionally ignored, prepend it with an underscore (e.g., `_error: unknown`) or omit it entirely if supported.