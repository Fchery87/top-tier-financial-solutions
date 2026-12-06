# React Components - Agent Development Guide

## Package identity
Reusable React 19 + TypeScript + Tailwind CSS components organized into design-system primitives (`src/components/ui/`), staff workspace components (`src/components/workspace/`), and client portal components (`src/components/portal/`).

## Patterns and conventions
- Use `cn()` from `@/lib/utils` for class merging and Tailwind utility classes for all styling.
- Add `'use client'` only on interactive leaf components; keep page auth and initial data loading in server components where practical.
- Use the shared accessible dialog component (`src/components/ui/`) so focus trapping and Escape handling stay consistent across desktop and 375px mobile viewports.
- Handle `!response.ok` on every mutation fetch and display feedback via `sonner` toast.
- Never render user-supplied HTML with `dangerouslySetInnerHTML` unless sanitized by a real HTML parser allowlist.
- Never persist client PII or credit report data to `localStorage`.

## Key files
- UI primitives: `src/components/ui/`
- Workspace shell & navigation: `src/components/workspace/WorkspaceShell.tsx`, `src/components/workspace/AdminSidebar.tsx`, `src/components/workspace/CommandPalette.tsx`
- Client workspace tabs: `src/components/workspace/client-detail/`
- Dispute wizard: `src/components/workspace/dispute-wizard/`
- Portal components: `src/components/portal/`
- Team management: `src/components/workspace/team/TeamManager.tsx`
