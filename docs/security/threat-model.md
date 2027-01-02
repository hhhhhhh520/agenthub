# AgentHub Threat Model

> Scope: AgentHub 0.2.x (`master`), local single-user and 2–5 person LAN deployment (updated 2027-01-02).
> This document describes trust boundaries and known residual risk. It is not a
> claim that the system is free of vulnerabilities. Report issues through
> [SECURITY.md](../../SECURITY.md), not a public issue.

## 1. System overview

AgentHub is a Next.js application that runs on the user's machine. An
Orchestrator decomposes a task, assigns work to role agents, and runs each agent
over ACP v1 (Claude Code, OpenCode, or Codex) in isolated U14 task worktrees
(the sole execution architecture since v0.2.0; the legacy `AGENTHUB_U14_ISOLATION=off`
shared-directory path and `shadow-git` were retired). A stdio MCP server shares
task state and messages with the agents. Provider credentials and session data
are stored in a local SQLite database.

The system is local-first with an optional LAN access token gate (`src/proxy.ts`
supporting `AGENTHUB_ACCESS_TOKEN` and `AGENTHUB_READONLY_TOKEN`). It is not a
hosted multi-tenant SaaS and has no OS/container sandbox isolation.

## 2. Trust boundaries

```text
Browser
  |
  | 1. HTTP (no auth; loopback only by convention)
  v
Next.js API routes
  |
  | 2. Prisma / SQLite (plaintext local database)
  v
Process registry
  |
  | 3. spawn ACP adapter (absolute path; Windows `.cmd` wrapped via `cmd.exe`)
  v
ACP child process (Claude Code / OpenCode / Codex)
  |
  | 4. filesystem / shell / network with the user's OS permissions
  v
Project directory, shell, provider endpoints

MCP server  <-- 5. stdio, session-scoped -->  CLI child process
MCP server  ---> SQLite + project files

Agent/provider config  -- 6. HTTPS/loopback HTTP -->  external model endpoint
Attachments            -- 7. multipart upload -->  local uploads + agent context
GitHub PR / CI         -- 8. npm ci / build -->  dependency supply chain
```

1. **Browser → API.** Loopback (`127.0.0.1`) runs without login by default. When
   `AGENTHUB_ACCESS_TOKEN` (and optional `AGENTHUB_READONLY_TOKEN`) is configured,
   `src/proxy.ts` enforces HttpOnly signed Cookie / Bearer authentication and
   blocks write operations for read-only sessions (forwarding a sanitized
   `x-agenthub-access-role` request header). Do not bind `0.0.0.0` without setting
   an access token.
2. **API → SQLite.** The database is a local file. Provider keys are stored as
   plaintext columns and are not encrypted at rest. `POST /api/sessions/[id]/messages`
   enforces a role allowlist (blocking `system` forgery) and omits disk `Attachment.path`
   in responses; `POST /api/config` blocks protected `team_webhook_*` keys.
3. **API → ACP process.** `AcpAdapter` spawns the selected ACP agent binary and
   registers it as an external entry in `ProcessRegistry` for stop/delete and
   permission routing. Commands use absolute paths (Windows `.cmd` shims are
   wrapped via absolute `cmd.exe`), Git operations use `execFileSync` arg
   arrays without shell interpolation, and all child processes pass through
   `buildSanitizedChildEnv()`.
4. **ACP process → machine.** Once running, an agent has the same filesystem,
   shell, and network permissions as the user. Tool allowlists and permission
   modes narrow this (OpenCode headless turns explicitly deny mutating tools;
   independent read-only reviewers run headless with `permissionMode: undefined`
   and `disableMcp: true`; Codex `read-only` and Claude `default` fail closed if
   `setMode` fails; Codex `Agent.tools` remains a policy hint rather than a strict
   security boundary per option C; `isSensitivePath` matches any directory depth
   case-insensitively), and U14 worktrees isolate writes until Accept, but this
   is not an OS sandbox or container.
5. **MCP server & external MCP passthrough.** The built-in server runs as a child
   process launched directly via `process.execPath` + bundled `tsx`
   (`node_modules/tsx/dist/cli.mjs`, avoiding `npx`/`cmd.exe`) with the selected
   work dir. It enforces `isPathSafe`, `isSensitivePath`, and a 2 MB file size cap
   on `read_artifact`, skips `node_modules`/`.git` with a 500-entry cap on
   `list_files`, and shares the local SQLite database with `PRAGMA busy_timeout=5000`.
   External MCP configs (`<workspaceRoot>/mcp.json` / `.agenthub/mcp.json`) cannot
   shadow built-in `agenthub`, reject shell wrappers and SSRF URLs, block
   `${ENV:*}` expansion of `AGENTHUB_*`/`DATABASE_URL`/system secrets, and block
   host LLM/cloud credentials in project-level configs.
6. **Provider configuration.** Each agent can be pointed at an arbitrary HTTPS
   or loopback HTTP `baseUrl` (enforced via `assertSafeBaseUrl` across Claude,
   OpenCode, and decision-LLM channels); prompts and API keys are sent there.
   `/api/config/test-connection` rejects `useSaved: true` when `baseUrl` differs
   from the saved endpoint and sets `redirect: 'error'` on outbound probes.
7. **Attachments.** Uploaded files are written under `uploads/` and can be
   passed to an agent's context.
8. **Supply chain.** Dependencies are installed with `npm ci`; CI runs on
   `windows-latest`.

## 3. Assets

- Provider API keys (`Agent.apiKey`, `Provider.apiKey`, `AppConfig`);
- the user's source code and uncommitted changes in the selected project;
- shell and file access on the user's machine;
- session messages, task results, and agent process events;
- the local SQLite database and generated CLI configuration files;
- repository integrity and CI credentials/secrets.

## 4. Attacker model

In scope:

- untrusted repository content (README, issues, source comments) that an agent
  reads and may treat as instructions;
- untrusted agent output and cross-agent messages;
- a malicious or compromised provider `baseUrl`;
- a malicious attachment or project file;
- a network attacker if the service is exposed beyond loopback;
- a malicious dependency, external pull request, or CI change.

Out of scope:

- an attacker who already controls the user's OS account or machine;
- a compromised model provider that the user explicitly configured;
- denial of service against the user's own local instance;
- incorrect model output that does not cross a security boundary.

## 5. Threats and controls

| ID | Threat | Impact | Current controls | Residual risk |
| --- | --- | --- | --- | --- |
| TM-01 | Unauthenticated API exposed beyond loopback | Full control of sessions, agents, files, and CLI processes | `dev` binds `127.0.0.1`; optional `src/proxy.ts` dual-token gate (`AGENTHUB_ACCESS_TOKEN` / `_READONLY_TOKEN`); README & security policy warnings | `next start` binding is not enforced by default if no access token is set; never expose beyond loopback without configuring `AGENTHUB_ACCESS_TOKEN`. |
| TM-02 | Shell / argument injection in child process spawn | Command execution as the user | ACP commands use absolute paths (Windows `.cmd` wrapped via `cmd.exe`); Git & `worktreeSetup` use `execFileSync`/`spawn` with `shell: false` arg arrays (no `execSync` interpolation); tool allowlists & permission modes | New spawn sites or acceptance commands still require strict arg validation. |
| TM-03 | Provider keys at rest | Credential theft by another local process or backup leak | API responses mask keys; ACP injects provider env/settings in-memory without writing new CLI config dirs; `GET /api/config/orchestrator` is read-only and empty `apiKey` on `POST` preserves saved secrets | SQLite is plaintext; OS file ACLs are the effective boundary. Rotate keys if a backup or history is exposed. |
| TM-04 | MCP reads sensitive files or leaks host env | Prompt-injected agent or untrusted `.agenthub/mcp.json` reads `.env` or host secrets | Built-in `read_artifact` enforces `isPathSafe`, `isSensitivePath`, and 2 MB cap; `list_files` skips symlinks/`.git`/`node_modules` (500-entry cap); external MCP blocks `${ENV:*}` for `AGENTHUB_*`/`DATABASE_URL` and blocks host LLM/cloud keys in project configs | Custom non-standard secret filenames outside `isSensitivePath` can still be read; treat the selected project as trusted. |
| TM-05 | Prompt injection from repo content or agent messages | Agent performs unintended file/shell/network actions | Contract v1 (`authoritative_input`, `declaredFiles`, `outputSchema`); `POST /messages` blocks `role: 'system'` forgery; tool allowlists; default approval mode | LLM trust boundary remains; `auto` mode bypasses approvals; cross-agent messages have no provenance. |
| TM-06 | Path traversal, symlink, or junction escape | Read/write outside the workspace | `isPathSafe` / `isPathRootSafe`; UUID and ownership checks; sensitive-path blocklist; `list_files` skips symlinks; `node-modules.ts` blocks out-of-repo Junction escapes | TOCTOU between check and write; Windows junction/reparse-point edge cases. |
| TM-07 | SSRF or credential egress through `baseUrl` / webhooks | Keys and prompts sent to an attacker-controlled endpoint | `assertSafeBaseUrl` (HTTPS or loopback HTTP only); `/api/config/test-connection` blocks `useSaved: true` with altered `baseUrl` + `redirect: 'error'`; `/api/config` blocks `team_webhook_*` bypass; webhook blocks non-loopback HTTP and cloud metadata | No external host allowlist. A malicious provider config explicitly saved by the user still receives prompts/keys. |
| TM-08 | Inherited environment variables | Child CLI or proof command receives host credentials | `buildSanitizedChildEnv()` strips `NODE_ENV`, `DATABASE_URL`, `PORT`, `HOSTNAME`, `NEXT_*`, and `AGENTHUB_*` across ACP, proof, and worktree setup child processes | Non-prefixed user shell credentials may still be inherited when required by local toolchains; review before adding new spawn paths. |
| TM-09 | Supply-chain compromise | Malicious code in dependencies or CI | Lockfile; `npm ci`; Vitest/build/lint CI; architecture guards | Dependabot/CodeQL/branch protection are not enabled yet; external PRs need review. |
| TM-10 | Destructive file operations | User files deleted by cleanup logic | Production execution only warns on undeclared files; destructive cleanup is limited to isolated workspaces | Audit/classification bugs could still cause data loss; no trash/undo. |
| TM-11 | Inline HTML / artifact XSS | Script execution in the app origin | Legacy `WebPreview` iframe and `DOMPurify` path were retired on 2026-12-07 (`74ea830`); chat renders Markdown via React without raw HTML execution | No global CSP header; any future rich preview path must add sandbox/CSP review. |
| TM-12 | Malicious attachment | Parser abuse or unintended file handling | Per-file size limit; request-body byte limit; MIME allowlist; UUID filenames; cleanup | No antivirus/content inspection; parser vulnerabilities remain. |

## 6. Accepted risks

- **No API authentication** for the local single-user line. The app must stay on
  loopback. This is documented in `docs/design/roadmap-to-excellence.md` §8#1.
- **Agents have real file and command access** by design. Tool allowlists and
  permission modes reduce, but do not eliminate, this risk. Use `default` mode
  and trusted repositories.
- **Windows ACLs** are the effective permission boundary for generated config
  files. POSIX modes are only a hint on Windows.
- **Provider trust**: a provider configured by the user receives prompts and
  keys by design. Use only providers you trust.

## 7. Review triggers

Re-review this model when a change touches:

- API authentication, host binding, or CORS;
- `src/lib/adapter/**` (spawn, args, env, config files);
- `src/mcp-server/**` (tools, path checks, database access);
- `src/lib/path-safety.ts`, `src/lib/services/sensitive-paths.ts`, or workspace
  write paths;
- provider configuration, `baseUrl` handling, or credential storage;
- attachments, uploads, or body-size limits;
- `.github/workflows/**`, dependency policy, or release process.

## 8. References

- [SECURITY.md](../../SECURITY.md) — reporting and scope
- [Workspace and permissions](https://github.com/hhhhhhh520/agenthub/blob/main/docs/design/workspace-and-permissions.md)
- [Contract v1](https://github.com/hhhhhhh520/agenthub/blob/main/docs/discussions/agenthub-contract-v1.md)
- [Roadmap and accepted risk record](https://github.com/hhhhhhh520/agenthub/blob/main/docs/design/roadmap-to-excellence.md)
