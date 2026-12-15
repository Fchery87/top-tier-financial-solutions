# Workspace (Casework) - Agent Development Guide

## Package identity
Staff casework workspace for credit repair management: leads, clients, credit report review, dispute cycles, Letter Studio, billing, tasks, and messaging. Lives at `/workspace`, gated by `src/app/workspace/layout.tsx`. Configuration lives under `/workspace/settings/*` (gated by `settings:write` in `src/app/workspace/settings/layout.tsx`); `/admin/*` URLs redirect there via `next.config.ts`.

## Setup and run
```powershell
npm run dev
npm run typecheck
npm run lint
npx vitest run <path>
```

## Patterns and conventions

### File organization
- Layout: `src/app/workspace/layout.tsx` (server component enforcing auth, team role, and optional MFA before `WorkspaceShell` mounts).
- Pages: Route-based under `src/app/workspace/` (client detail tabs load server-side via `src/lib/client-workspace/loaders.ts`).
- Components: `src/components/workspace/` (shared dialog primitives, `AdminSidebar.tsx`, `WorkspaceShell.tsx`, `client-detail/`, `dispute-wizard/`).
- API endpoints: `src/app/api/workspace/` mirroring workspace domains. `/api/admin/*` is retired (`410 Gone`).

### Authentication and authorization
- Team roles are `user`, `staff`, `admin`, and `super_admin`. Use `isTeamRole()` for navigation and `can()` / `requireCapability()` (`@/lib/capabilities`, `@/lib/admin-session`) for authorization.
- Every `/api/workspace/*` route calls `requireCapability('<capability>')` and wraps denials in `capabilityDeniedResponse()`.
- When `MFA_REQUIRED_FOR_TEAM=true`, unenrolled team users receive 403 `{ code: 'MFA_ENROLLMENT_REQUIRED' }` on API routes and redirect to `/settings/security` from layouts.

### Data fetching
- Prefer server-component loaders (`src/lib/client-workspace/loaders.ts`) for tab initial data.
- For client mutations, call `/api/workspace/*` routes with `fetch`, check `response.ok`, and surface errors via `sonner` toast.

## Key files
- Workspace layout guard: `src/app/workspace/layout.tsx`
- Workspace shell & sidebar: `src/components/workspace/WorkspaceShell.tsx`, `src/components/workspace/AdminSidebar.tsx`
- Client workspace loaders: `src/lib/client-workspace/loaders.ts`
- Team management: `src/app/workspace/settings/team/page.tsx`, `src/app/api/workspace/team/route.ts`

## Gotchas
- Never store client PII or dispute wizard drafts in `localStorage`.
- Always decrypt PII (`decryptClientData`, `decryptNegativeItemData`) before returning data to workspace screens or PDFs/HTML reports.
- `service_engagements.lifecycle_stage` is the canonical lifecycle stage (`clients.stage` was dropped in migration 0068). Change it only through `checkStageGate` + `setEngagementStage`.
- Clients are archived (`clients.archived_at`), never hard-deleted; CROA and billing records reference them with `onDelete: restrict`.
