<div align="center">

# AgentHub

**A chat-style multi-agent workspace for coding agents.**

English | [简体中文](README.md)

[![CI](https://github.com/hhhhhhh520/agenthub/actions/workflows/ci.yml/badge.svg)](https://github.com/hhhhhhh520/agenthub/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.2.0-blue)](package.json)
[![Tests](https://img.shields.io/badge/tests-1691%20passing-brightgreen)](tests/)
[![Next.js](https://img.shields.io/badge/Next.js-16-black)](https://nextjs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-blue)](https://www.typescriptlang.org)

![AgentHub dashboard](docs/screenshots/01-dashboard.png)

![Create, execute, reuse](docs/screenshots/flow-storyboard.png)

</div>

## Demo

[![AgentHub 3-minute demo](docs/demo/poster.jpg)](docs/demo/agenthub-demo-3min.mp4)

## What it is

AgentHub is a local-first workspace where you describe a task in chat and an Orchestrator assembles a team of role agents — PM, architect, frontend, backend, test, and design — to work on a real repository. Each agent runs over ACP v1 (Claude Code, OpenCode, or Codex).

It is not a model and not an IDE. It is the **orchestration and boundary layer above agent CLIs**: agent selection, task decomposition, serialized execution, file-boundary audits, permission approvals, and retries.

## Who it is for

- Developers already using Claude Code, OpenCode, or Codex who want multiple agents to collaborate on one repository.
- Windows users: the test suite runs on `windows-latest`, and the adapters handle npm `.cmd` shims and Windows process-tree / CWD orphan cleanup.
- **Not yet** for multi-tenant SaaS, enterprise SSO/RBAC, or raw public-internet exposure. An optional LAN access gate (`AGENTHUB_ACCESS_TOKEN` / `AGENTHUB_READONLY_TOKEN`) is built in for 2–5 person local/LAN teams.

## What it does

- **Multi-agent orchestration** — seven preset agents (including the Orchestrator); group chat, 1:1 chat, and @mentions.
- **Alignment before execution** — PM confirms scope, the architect decomposes tasks, and agents ask clarifying questions. Three failed decompositions stop for human input.
- **Task Contracts & Proof of Done (Phase 2.9 / 2.10 P0)** — architect plans compile into validated `TaskContract` files (checking requirement coverage, role tool capabilities, overlapping-file order, acceptance-command satisfiability — automatically recognizing pre-existing files in brownfield repos while requiring greenfield plans to declare matching-ecosystem test files and `package.json`/Vite `index.html` — and non-overlapping `allowedScopes` for parallel tasks; fail-closed `PLAN_INVALID`); U14 tasks transition `pending → in_progress → reviewing → completed` only after deliverables, tri-state diff, empty `blocked_reason`, schema (soft by default, explicit hard opt-in), and real acceptance command exit codes pass and persist `proof.json`; regular failures keep the worktree + CLI session for incremental repair and repeated identical failure fingerprints stop-loss as `failed`; unified process-tree + worktree teardown in `u14/lifecycle.ts` excludes short generic task IDs and host ancestor processes.
- **File-boundary audits** — every task runs in its own isolated git worktree and is audited against `declaredFiles` / `allowedScopes`. Undeclared sensitive paths fail the task with preserved evidence; ordinary out-of-scope files are quarantined without touching shared project files.
- **Task-level isolation, topological Accept All & Mid-flight Steer (sole execution architecture)** — tasks run in isolated git worktrees (clean Git repos ≥500 tracked files auto-switch to shared-object `git-shared` fast mode without touching `projectDir/.git`), with optional `.agenthub/workspace.json` `copyFiles`/allowlisted `worktreeSetup`, `pnpm --offline` hardlink seeding, and 2-level Monorepo `node_modules` reuse; Accept writes back to `projectDir` with per-task Diff (including zero-token static hygiene/secret audit and one-click independent read-only AI review)/Reject/Rollback or one-click topological `Accept All` (optionally creating a clean Git delivery branch and PR with `proof.json` summaries); lock-free Mid-flight Steer queues or dismisses corrective instructions mid-run.
- **External MCP passthrough & project-native Lint hard gate (Phase 2.11)** — mount external MCP servers (e.g. `oraios/serena` LSP) via `<workspaceRoot>/mcp.json` or `<projectDir>/.agenthub/mcp.json` with `${WORK_DIR}`/`${ENV:VAR}` expansion and security guards (never shadows built-in `agenthub`, blocks shell wrappers & SSRF); `verifyTaskProof` auto-runs installed project `eslint --quiet` / `npm run lint`, `tsc --noEmit` / `npm run typecheck`, and host `ruff check` on changed files; Plan Compiler allows `turbo`/`nx`/`make`/`eslint`/`biome`/`ruff`.
- **Run analytics, project memory & small-team sharing (`/analytics` · `/team`)** — `/analytics` aggregates cross-session first-try pass rate, duration, uncached/cached tokens, per-model efficiency, and common failure reasons (with state-machine diagnostics tucked under `/analytics/diagnostics`); the right task panel surfaces per-session run history, budget circuit-breaking, 90m configurable deadlines, and `.agenthub/{MEMORY.md,skills/*.md}` + cross-session lessons; `/team` provides optional LAN admin/readonly token gating, secret-stripped repo team config import/export (`.agenthub/team-config.json`), and signed Feishu/DingTalk/Slack/generic Webhooks.
- **Three assistants over ACP (the only transport)** — Claude Code, OpenCode and Codex share one ACP v1 interface. The legacy Claude/OpenCode CLI adapters and the `AGENTHUB_AGENT_TRANSPORT` switch were removed. Adapters live outside the project and are never downloaded at startup.
- **Role identity & permission guardrails** — agents speak as their role instead of the CLI; ACP supports per-write confirmation with default/auto modes. Identity/platform changes reset stale sessions.
- **Session management** — search, project/time grouping, rename, auto-title from the first request, and bulk archive/delete.
- **Readable tasks, DAG flow & Quiet Studio UI** — batched task progress with an interactive zero-dependency SVG DAG graph (transitive-edge folding, live tool-stream inspector on running nodes, zoomable panoramic dialog, clickable Diff/trace/redo), resizable/collapsible right panel, display-layer execution plan cards with zero-latency deterministic action buttons (confirm requirements / approve execution / resume), in-chat task progress cards, instant group-creation dialog preselecting core dev roles, wide split/unified highlighted task Diff viewer with code checks and read-only AI review, unified light/dark dashboard surfaces, system-event drawer, and downloadable traces.
- **Guided onboarding** — a setup checklist, example prompts in an empty workspace, alignment-flow explanation, and a first-deliverable hint.
- **Stop and recover** — one session runs serially; stop/delete cancels work and waits for real process exit; failed or blocked tasks can be edited, retried, and cascaded downstream.
- **Streaming and replay** — sessions keep running in the background. Reconnect after a refresh or open the same session in another tab to follow live progress.
- **Inline outputs & task review** — code blocks and attachment file cards in chat; code diffs use task-level U14 Diff / Accept / Reject / Rollback.

## Quick start

**Requirements:** Node.js 20.19+ and at least one AI CLI:

- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) (`npm install -g @anthropic-ai/claude-code`)
- [OpenCode CLI](https://open-code.ai) (`npm install -g opencode`)

```bash
git clone https://github.com/hhhhhhh520/agenthub.git
cd agenthub
npm install
npx prisma db push
npx tsx prisma/seed.ts
npm run dev
```

Open http://localhost:3000. The first run opens a Setup Wizard for the CLI and agent configuration.

### Windows one-click launcher & desktop shortcut

```powershell
# Create desktop icon AgentHub.lnk (add -IncludeStopShortcut for a stop icon too)
powershell -ExecutionPolicy Bypass -File scripts/windows/create-desktop-shortcut.ps1

# Start silently in background and open an Edge --app standalone window / stop cleanly
powershell -ExecutionPolicy Bypass -File scripts/windows/start-agenthub.ps1
powershell -ExecutionPolicy Bypass -File scripts/windows/stop-agenthub.ps1
```

### macOS / Linux one-click scripts & Docker

```bash
# macOS / Linux (installs Claude Code & Codex ACP adapters into ~/.agenthub-acp)
bash scripts/unix/install-acp-adapters.sh
bash scripts/unix/start-agenthub.sh          # flags: --port 3000 --lan --rebuild --no-browser
bash scripts/unix/stop-agenthub.sh

# Docker (persists /data, /workspaces, /acp-home; set AGENTHUB_ACCESS_TOKEN on LAN)
docker compose up -d --build
```

## Security model

- **Local passwordless by default; optional LAN access gate.** `npm run dev` binds to `127.0.0.1`; before binding `0.0.0.0` on a LAN, set `AGENTHUB_ACCESS_TOKEN` (and optional `AGENTHUB_READONLY_TOKEN`) to enforce signed HttpOnly Cookie / Bearer auth and 403 write blocks for read-only viewers. Do not expose directly to the public internet.
- **Agents have real file and command access.** They read and write files and run commands in the project directory you select; Claude Code, OpenCode and Codex all support `default` per-write confirmation or `auto`. Only use trusted repositories.
- **Do not post secrets.** Report vulnerabilities through [SECURITY.md](SECURITY.md), not a public issue with API keys or exploit details. See the [threat model](docs/security/threat-model.md) for trust boundaries and accepted risks.

## How it works

```text
Browser
  |
Next.js app (SSE)
  |-- Orchestrator: align -> DAG decomposition -> batched execution -> boundary audit -> verify/correct
  |-- Contract v1: authoritative input / declaredFiles / outputSchema / CLI session
  |-- Session lock & cancellation: serial execution, confirmed process exit on stop/delete
  |-- Adapters: unified ACP v1 (Claude Code / OpenCode / Codex)
  `-- MCP server: read_artifact / list_files / list_tasks / post_message / read_messages / submit_task_result
```

Stack: Next.js 16 · TypeScript · TailwindCSS 4 + shadcn/ui · Prisma 7 + SQLite · ACP SDK.

## Testing and CI

```bash
npm test          # Vitest + coverage
npm run test:e2e  # Playwright UI E2E
```

Baseline (2027-01-01): **197 test files (195 passed / 2 skipped), 1,691 passed / 2 skipped**, Playwright E2E 13/13. CI runs full Vitest + `next build` on `windows-latest`, ESLint 0-error + Linux compatibility & build gates on `ubuntu-latest` on pushes to `master` and pull requests.

## Status and roadmap

- [x] Multi-agent orchestration, Contract v1, file-boundary audits, unified ACP three-assistant transport, U14 isolation + event-driven concurrency pool + shared-object large-repo fast mode + topological branch Accept All, Mid-flight Steer, Phase 2.9/2.10/2.11 Proof of Done (external MCP passthrough, Monorepo worktree setup, project-native lint gate & independent read-only pre-accept reviewer), B4-Go greenfield / brownfield / 6-package Monorepo E2E passes, and small-team LAN gate / template sharing / Webhooks
- [x] macOS / Linux POSIX process-tree cleanup, one-click shell launchers, Docker packaging & Linux CI gate
- [ ] 3-platform mixed eval (Claude Code + OpenCode + Codex)
- [ ] v0.2.0 GitHub Release with install and upgrade notes (see [v0.2.0 release notes](docs/releases/v0.2.0.md))

## Docs

- [Start here](docs/START-HERE.md) (Chinese) — call chain, must-read files, where to change what
- [Glossary](docs/GLOSSARY.md) (Chinese) — states, events, workflow terms
- [Feature truth](docs/FEATURE-TRUTH.md) (Chinese) — evidence and known gaps
- [Contract v1](docs/discussions/agenthub-contract-v1.md)
- [3-minute demo video](docs/demo/agenthub-demo-3min.mp4) (2:03, Chinese narration)
- [3-minute demo script](docs/demo-3min.md)
- [Next-stage TODO](docs/TODO-NEXT.md) (Chinese) — Phase 2.7–2.10, 30-item chassis hardening, Accept All / Mid-flight Steer, [B4-Go zero-intervention full-stack E2E pass](docs/reports/2026-12-26-phase210-ab-eval-b4-go/README.md), and small-team LAN pack landed
- [Task execution contract](docs/design/task-execution-contract.md) (Chinese) — TaskContract / Plan Compiler / Proof of Done / Resource Ownership ([Phase 2.9 3-model re-eval](docs/reports/2026-12-06-phase29-three-model-eval/README.md))
- [ACP three-assistant acceptance](docs/reports/2026-11-22-acp-three-agent-acceptance/README.md) (Chinese) — normal/U14 mixed, per-write approval, failure/redo, stop, refresh recovery, Chinese paths, rename, discussion; Codex arbitrary tool whitelist accepted as a documented difference (option C)
- [ACP three-assistant transport](docs/design/acp-agent-transport.md) (Chinese) — shared ACP v1, resume ids, permissions/stop/MCP, capability differences
- [U14 isolated workspace](docs/design/u14-isolated-workspace.md) (Chinese) — sole execution architecture (3/3 accepted; legacy `off` path retired)
- [v2 design decisions](docs/design/agenthub-v2-design-decisions.md)
- [Workspace and permissions](docs/design/workspace-and-permissions.md)
- [Issue log](issues/)

Most design docs are currently in Chinese; English summaries are being added.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) (currently in Chinese). This is a single-maintainer project, so reviews may take time.

## License

[MIT](LICENSE)
