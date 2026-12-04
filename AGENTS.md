# Repo Instructions

## Pre-Push Gate
> [!IMPORTANT]
> Run `pnpm check:changed` after your last edit/rebase, right before every push. Never `--no-verify`.
> Use `gh run watch <run-id> --compact --exit-status` or `gh pr checks --watch` instead of polling CI.

## Testing & Verification
- **Do not add tests by default.** Add a test only when it fails if your change is reverted, hardcodes expected values (never computed by production code, locale files, or mocks), and runs at the single layer that owns the behavior. See [test-antipatterns.md](./docs/agents-md-refs/test-antipatterns.md).
- UI/E2E launches must set `ORCA_BACKGROUND_LAUNCH=1` and never steal focus; use Playwright CDP (`$electron`), not computer-use. Details in [`tests/AGENTS.md`](./tests/AGENTS.md) and [`tests/e2e/AGENTS.md`](./tests/e2e/AGENTS.md). Presentational snapshots: `pnpm fixtures:shot <id>`.
- Vague module names (`helpers`/`utils`/`common`/`misc`/`shared-stuff`) and daemon endpoint static invariants are mechanically enforced by `config/scripts/static-analysis/repository-layout/`.

## Design System
- Follow [`docs/STYLEGUIDE.md`](./docs/STYLEGUIDE.md), tokens in `src/renderer/src/assets/main.css`, and shadcn primitives in `src/renderer/src/components/ui/`.

## First Class Citizens & Footguns
1. **Cross-Platform (mac/linux/windows)**: Guard platform-specific behavior at runtime; read [`docs/agents-md-refs/cross-platform-support.md`](./docs/agents-md-refs/cross-platform-support.md) before changing platform/shell/path/native code.
2. **Remote hosts**, **Mobile**, and **Folder Workspaces** (don't assume every workspace is a git worktree).
3. **Git / GitHub**: Read [`docs/agents-md-refs/git-workflow.md`](./docs/agents-md-refs/git-workflow.md) before changing `git`/`gh`/source-control/review code.
4. **Terminal Daemon**: Read [`src/main/daemon/AGENTS.md`](./src/main/daemon/AGENTS.md) before changing daemon socket/endpoint ownership code.
