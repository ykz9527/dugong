# dugong hub

HTTP API, realtime updates, task orchestration and Telegram bot for the dugong hub.

## What it does

- Telegram bot for notifications and the Mini App entrypoint.
- HTTP API for sessions, messages, permissions, machines, and files.
- Server-Sent Events stream for live updates in the web app.
- Socket.IO channel for CLI connections.
- Serves the web app from `web/dist` or embedded assets in the single binary.
- Persists state in SQLite.

## Configuration

See `src/configuration.ts` for all options.

### Required

- `CLI_API_TOKEN` - Base shared secret used by CLI and web login. Clients append `:<namespace>` to keep work apart (not access control: any holder of the base token can pick any namespace). Auto-generated on first run if not set.

### Optional (Telegram)

- `TELEGRAM_BOT_TOKEN` - Token from @BotFather.
- `DUGONG_PUBLIC_URL` - Public HTTPS URL for Telegram Mini App access. Also used to derive default CORS origins for the web app.

### Optional (Voice)

Dictation and voice-assistant provider keys can also be added from **Settings → Voice** (stored in `settings.json` under `providerCredentials`; env vars still win when set at process start).

- `ELEVENLABS_API_KEY` - ElevenLabs API key for voice assistant + dictation.
- `ELEVENLABS_AGENT_ID` - Custom ElevenLabs agent ID (auto-created if not set).
- `GEMINI_API_KEY` / `GOOGLE_API_KEY` - Gemini Live voice assistant.
- `DASHSCOPE_API_KEY` / `QWEN_API_KEY` - Qwen Realtime voice assistant.
- `OPENAI_API_KEY` - OpenAI dictation (`gpt-transcribe` / `gpt-live-transcribe`).
- `DEEPGRAM_API_KEY` - Deepgram dictation (`nova-3`, standard and realtime).
- `GROQ_API_KEY` - Groq dictation (`whisper-large-v3`).
- `TRANSCRIPTION_BASE_URL` and `TRANSCRIPTION_MODEL` - OpenAI-compatible/local transcription endpoint and model.
- `TRANSCRIPTION_API_KEY` - Optional bearer token for the OpenAI-compatible endpoint.

### Optional

- `DUGONG_LISTEN_HOST` - HTTP bind address (default: 127.0.0.1).
- `DUGONG_LISTEN_PORT` - HTTP port (default: 3006).
- `CORS_ORIGINS` - Comma-separated origins, or `*`.
- `DUGONG_HOME` - Data directory (default: ~/.dugong).
- `DB_PATH` - SQLite database path (default: DUGONG_HOME/dugong.db; an older `hapi.db` there is renamed on start).
- `TELEGRAM_NOTIFICATION` - Enable/disable Telegram notifications (default: true).
- `DUGONG_RELAY_API` - Relay API domain (default: relay.hapi.run).
- `DUGONG_RELAY_AUTH` - Explicit relay auth key. By default the hub obtains and persists an individually revocable key from the relay. A persisted key rejected with HTTP 403 is discarded and reissued once; an explicitly configured environment key must be updated manually.
- `DUGONG_RELAY_FORCE_TCP` - Force TCP relay mode (true/1).
- `VAPID_SUBJECT` - Contact email/URL for Web Push.
- `DUGONG_HUB_LABEL` - Name this hub gives itself in bug reports, e.g. `37.1` (default: hostname:port).
- `DUGONG_PILOT_USERS` - Comma-separated workspace user ids or names (owner namespace) who get the dugong 2.0 behaviour (`docs/dugong-2.0/README.md`). Unset: 2.0 is off for everyone.
- `DUGONG_AUTO_REVIEW_FLAVOR`, `DUGONG_AUTO_REVIEW_MODEL`, `DUGONG_AUTO_REVIEW_MACHINE` - Runner flavor (`claude` or `agy`), model, and machine id for dugong 2.0's automatic PR review of pilot cards (one tool-less prompt on the runner, default host machine). Default is cross-family: `claude`-authored cards review with `agy` (`gemini-4-neon-medium`, falling back to cross-tier `claude` if `agy` is unavailable); `agy`/`gemini` and other cards (`codex`, …) review with `claude` (`opus`, falling back to `agy`). Setting flavor or model pins a single reviewer target.
- `DUGONG_BUG_ADMINS` - Comma-separated workspace user ids or names (owner namespace) who see and handle every bug report. Unset: everyone in the owner namespace.
- `DUGONG_BUG_INTAKE_TOKEN` - Makes this hub the bug report center: other hubs presenting this token may forward reports to it. Unset: intake is off.
- `DUGONG_BUG_CENTER_URL`, `DUGONG_BUG_CENTER_TOKEN` - Forward this hub's bug reports to the center at that URL with its intake token (both or neither). Reports are kept here too; the center owns their status, and this hub mirrors it every minute and pushes the reporter.
- `DUGONG_BUG_TRIAGE_MACHINE`, `DUGONG_BUG_TRIAGE_MODEL` - Machine whose runner triages bug reports (default: the runner on the hub's own host, else any online one in the owner namespace) and its model (default `haiku`). The title provider's endpoint, when configured, is used instead. Only a hub that does not forward triages.
- `DUGONG_BUGFIX_DISABLED=1` - Turn automatic bug report triage (and fix cards) off.
- `DUGONG_BUGFIX_REPO` - A dugong checkout on the fixing machine. Set, queued dugong bugs get a fix card there: a Claude task card in a fresh worktree, run in the runner's bugfix sandbox (see the CLI README), which reports through the `bug_report_progress` tool; on `fixed` the hub pushes the branch (no hooks) and opens the pull request. Unset, reports stop at `queued`.
- `DUGONG_BUGFIX_MACHINE` - Runner to fix on (default: the hub host's own). `DUGONG_BUGFIX_BASE_REF` - Branch point, fetched first (default `origin/main`).
- `DUGONG_BUGFIX_DAILY_LIMIT` (default 3; S1 may use one more), `DUGONG_BUGFIX_PER_REPORTER_DAILY` (default 2), `DUGONG_BUGFIX_TIMEOUT_MINUTES` (default 90) - One card at a time within these.
- `DUGONG_BUGFIX_PROFILES` - JSON per severity, e.g. `{"S1":{"model":"opus","effort":"high"},"S3":{"model":"sonnet"}}`.
- `DUGONG_DEPLOY_CONFIG` - Path to a JSON file describing where the programs live; set (with fix cards on), merged fix PRs get one-tap deploys. Every 5 minutes the hub looks for fix PRs that were merged and starts a check run in its own systemd unit (`systemd-run --user`, `dugong deploy-run`): fetch main, the never-auto list (`hub/src/deploy/policy.ts`), size and secrets scan, schema unchanged, disk, install, typecheck, all tests, fixtures, the reproduce test (fails without the fix, passes with it), build, and a dry run on a database copy. Then admins get a push; tapping 「部署」 backs up the binary and database, swaps them in the runbook's order, watches for 15/30 minutes and puts the old binary back if `/health`, the runner, the error rate or a machine goes wrong. A rollback sends the fix back to its card and pauses automatic checks. Example:

  ```json
  {
      "repo": "~/dugong-bugfix",
      "envFile": "~/.config/dugong-local.env",
      "hub": { "unit": "dugong-local-hub", "binary": "~/.local/bin/dugong-local-bin", "url": "http://127.0.0.1:3008", "backupDir": "~/.pitwall-local/backups", "minFreeGb": 5 },
      "runner": { "unit": "dugong-local-runner", "stop": ["~/.local/bin/dugong-local", "runner", "stop"], "stateFile": "~/.pitwall-local/runner.state.json" },
      "extraRunners": [
          { "name": "37.2 → 37.1", "host": "10.176.37.2", "unit": "pitwall-runner-37-1", "binary": "~/.local/bin/dugong-37-1-bin" },
          { "name": "37.1 → 37.2", "unit": "pitwall-runner", "binary": "~/.local/bin/dugong-37-2-bin" }
      ],
      "dryRun": { "port": 3133, "lanHost": "10.176.37.1" }
  }
  ```

  `repo` is a clone whose `origin` is the public repo. `extraRunners` are swapped only when `cli/` or `shared/` changed. Optional: `branch` (main), `buildRoot` (/tmp), `testTmpRoot` (/var/tmp), `watchMinutes` ({web: 15, other: 30}), `command` (how to start `deploy-run`; default this executable).

## Running

Binary (single executable):

```bash
export TELEGRAM_BOT_TOKEN="..."
export CLI_API_TOKEN="shared-secret"
export DUGONG_PUBLIC_URL="https://your-domain.example"

dugong hub
```

`dugong server` remains supported as an alias.

If you only need web + CLI, you can omit TELEGRAM_BOT_TOKEN.
To enable Telegram, set TELEGRAM_BOT_TOKEN and DUGONG_PUBLIC_URL, start the hub, open `/app`
in the bot chat, and bind the Mini App with `CLI_API_TOKEN:<namespace>` when prompted.

From source:

```bash
bun install
bun run dev:hub
```

## HTTP API

See `src/web/routes/` for all endpoints.

### Authentication (`src/web/routes/auth.ts`)

- `POST /api/auth` - Get JWT token (Telegram initData or `CLI_API_TOKEN[:namespace]`).
- `POST /api/bind` - Bind a Telegram account using initData + `CLI_API_TOKEN:<namespace>`.

### Sessions (`src/web/routes/sessions.ts`)

- `GET /api/sessions` - List all sessions. `?workspaceUser=<id>` narrows to sessions running under that user's directories.
- `GET /api/sessions/:id` - Get session details.
- `POST /api/sessions/:id/abort` - Abort session.
- `POST /api/sessions/:id/switch` - Switch session to remote mode.
- `POST /api/sessions/:id/resume` - Resume inactive session.
- `POST /api/sessions/:id/upload` - Upload file (base64, max 50MB).
- `POST /api/sessions/:id/uploads` - Initialize chunked streaming upload (configurable max via `DUGONG_MAX_UPLOAD_BYTES`, default 512 MiB, clamped to 10 GiB).
- `POST /api/sessions/:id/uploads/:uploadId/chunk?index=<n>` - Stream binary chunk (`application/octet-stream`, 1 B – 8 MB).
- `POST /api/sessions/:id/uploads/:uploadId/finalize` - Finalize chunked upload and authorize file identity.
- `POST /api/sessions/:id/uploads/:uploadId/abort` - Abort chunked upload and delete partial file.
- `POST /api/sessions/:id/upload/delete` - Delete uploaded file.
- `POST /api/sessions/:id/archive` - Archive active session.
- `PATCH /api/sessions/:id` - Rename session.
- `DELETE /api/sessions/:id` - Delete inactive session.
- `GET /api/sessions/:id/slash-commands` - List slash commands.
- `GET /api/sessions/:id/skills` - List skills.
- `POST /api/sessions/:id/permission-mode` - Set permission mode.
- `POST /api/sessions/:id/model` - Set model preference.
- `POST /api/sessions/:id/effort` - Set Claude effort preference.

### Workspace users (`src/web/routes/workspaceUsers.ts`)

View scoping for a shared hub, not authentication: a workspace user is a name plus a set of
root directories, and `?workspaceUser=<id>` on `GET /api/sessions` / `GET /api/tasks` hides
everything not running under them. Anyone in the namespace can read and edit the list.

- `GET /api/workspace-users` - List users in the namespace.
- `POST /api/workspace-users` - Create one (`{ name, paths }`).
- `PATCH /api/workspace-users/:id` - Rename or replace the path set.
- `DELETE /api/workspace-users/:id` - Remove one. Never touches their sessions or tasks.

### Tasks (`src/web/routes/tasks.ts`)

- `GET /api/tasks` - List tasks (`?workspaceUser=<id>` filters like sessions).
- `POST /api/tasks` - Create a task; with `start` the orchestrator launches it on the chosen machine.
- `POST /api/tasks/adopt` - Turn an existing Claude or Codex session into a task.
- `GET /api/tasks/:id`, `PATCH /api/tasks/:id`, `DELETE /api/tasks/:id` - Read, edit, delete. Deleting a task whose agent is still running needs `?stopRun=true` (otherwise 409).
- `POST /api/tasks/:id/move` - Change the status column only; never starts or stops an agent.
- `POST /api/tasks/:id/start`, `POST /api/tasks/:id/cancel` - Start a run, stop the running one.
- `POST /api/tasks/:id/archive`, `POST /api/tasks/:id/unarchive` - Archive (optionally stopping the run) and restore.
- `GET /api/tasks/:id/runs` - Run history.
- `GET /api/tasks/:id/auto-reviews` - dugong 2.0 automatic reviews of the card's PR, newest first (pilot cards only).
- `POST /api/tasks/:id/pr`, `POST /api/tasks/:id/pr/refresh`, `DELETE /api/tasks/:id/pr` - Open, refresh, or forget the task's pull request.

### Task schedules (`src/web/routes/taskSchedules.ts`)

- `GET /api/schedules` - All schedules in the namespace.
- `GET /api/tasks/:id/schedule`, `PUT /api/tasks/:id/schedule`, `DELETE /api/tasks/:id/schedule` - Read, set, remove a task's schedule.
- `POST /api/tasks/:id/schedule/{pause,resume,run-now}` - Pause, resume, run once now.
- `GET /api/tasks/:id/schedule/slots` - Upcoming run times.

### Task assistant (`src/web/routes/assistant.ts`)

- `GET /api/assistant/session`, `PUT /api/assistant/agent`, `PUT /api/assistant/machine` - The workspace user's assistant session, its agent, and the machine it is pinned to (`null` = automatic; a pinned machine that is offline is an error, not a fallback).
- `POST /api/assistant/session` - Find, wake or start the assistant without sending anything, so files can be uploaded (`POST /api/sessions/:id/upload`) to the machine it runs on.
- `POST /api/assistant/messages` - Send a message, optionally about one task, with uploaded files as `attachments` (text may be empty then).
- `GET/POST /api/assistant/memories`, `PATCH/DELETE /api/assistant/memories/:id`, `POST /api/assistant/memories/:id/undo` - Memory.
- `GET /api/assistant/grants`, `DELETE /api/assistant/grants/:id` - Standing grants.
- `GET /api/assistant/questions`, `POST /api/assistant/questions/:id/answer` - Decisions the assistant made and asks about afterwards.

### Bug reports (`src/web/routes/bugReports.ts`)

- `POST /api/bug-reports` - File a report: text, up to 3 base64 screenshots (5 MB each), the browser's context, optionally a session. The hub adds its version, the session, machine and task, the shape of the last 20 messages (text only when `includeMessageBodies`), and its own redacted log lines from the last 5 minutes.
- `GET /api/bug-reports?workspaceUser=` - The selected workspace user's reports; `&scope=all` lists every report for admins. The response says whether the caller is an admin.
- `GET /api/bug-reports/:id`, `GET /api/bug-reports/:id/screenshots/:index` - A report with its timeline (context for admins only), and its screenshots.
- `POST /api/bug-reports/:id/events` - Admins: change the status and/or add a note to the timeline. The reporter's devices (those that picked that workspace user) get a Web Push. 409 for a report forwarded to the center.
- `POST /api/bug-reports/intake` - Center only, `Authorization: Bearer <DUGONG_BUG_INTAKE_TOKEN>` (not a user JWT): take a report from a forwarding hub. Idempotent per (source hub, origin id).
- `POST /api/bug-reports/intake/status` - Center only, same token: status and timeline of forwarded reports by center id.
- `POST /api/bug-reports/:id/reply` - The reporter adds a line. While the report is `needs_info` this answers triage's question and triage runs again. On a forwarding hub the reply goes to the center first (409 until the report is delivered, 502 if the center cannot be reached).
- `POST /api/bug-reports/:id/triage` - Admins: set the classification and severity (`classification: dugong_bug` turns a dead end back into `queued`), or `retriage: true` to run triage again.
- `POST /cli/bugfix/progress` - CLI token: a fix card's `bug_report_progress` call (`reproduced`, `cannot_reproduce`, `fixed`, `needs_human`). The session decides which report moves.
- `GET /api/bug-reports/deploys?workspaceUser=` - Admins: recent deploy runs with their steps (`configured: false` without a deploy config).
- `POST /api/bug-reports/deploys/check` - Admins: start a check run over every merged fix waiting for deploy (also after a rollback paused automatic checks).
- `POST /api/bug-reports/deploys/:id/confirm`, `POST /api/bug-reports/deploys/:id/cancel` - Admins: deploy a run whose checks passed, or don't.
- `GET /cli/deploy/status` - CLI token: sessions mid-turn and machines online, for the deploy process.
- `POST /api/bug-reports/intake/reply` - Center only, intake token: a reporter's reply relayed by a forwarding hub.

### Settings, git hosts, storage

- `GET/PUT /api/hub-settings` - Hub-wide settings (`src/web/routes/hubSettings.ts`).
- `GET/PUT /api/git-host/tokens`, `DELETE /api/git-host/tokens/:host` - Tokens used to open pull requests (`src/web/routes/gitHost.ts`).
- `GET /api/storage/sqlite` - Database, WAL and SHM sizes (`src/web/routes/storage.ts`).

### Messages (`src/web/routes/messages.ts`)

- `GET /api/sessions/:id/messages` - Get messages (paginated).
- `POST /api/sessions/:id/messages` - Send message.

### Permissions (`src/web/routes/permissions.ts`)

- `POST /api/sessions/:id/permissions/:requestId/approve` - Approve permission.
- `POST /api/sessions/:id/permissions/:requestId/deny` - Deny permission.

### Machines (`src/web/routes/machines.ts`)

- `GET /api/machines` - List online machines.
- `POST /api/machines/:id/spawn` - Spawn new session on machine.
- `POST /api/machines/:id/list-directory` - List a directory within the runner's workspace roots.
- `POST /api/machines/:id/create-directory` - Create one folder within the runner's workspace roots.
- `POST /api/machines/:id/paths/exists` - Check if path exists.

### Usage (`src/web/routes/usage.ts`)

- `GET /api/insights` - Work, waiting, tokens and turns per session and day for the last 28 days (`timeZone`, `workspaceUser`; cached 5 minutes). Bug admins get every user, others only their own.
- `GET /api/usage/summary` - Get cache-aware token usage for the owner namespace (`range=7d|30d|all`).

### Git/Files (`src/web/routes/git.ts`)

- `GET /api/sessions/:id/git-status` - Git status.
- `GET /api/sessions/:id/git-diff-numstat` - Diff summary.
- `GET /api/sessions/:id/git-diff-file` - File-specific diff.
- `GET /api/sessions/:id/file` - Read file content.
- `GET /api/sessions/:id/files` - File search with ripgrep.

### Events (`src/web/routes/events.ts`)

- `GET /api/events` - SSE stream for live updates.
- `POST /api/visibility` - Report client visibility state.

### Voice (`src/web/routes/voice.ts`)

- `POST /api/voice/token` - Get ElevenLabs conversation token.
- `GET /api/voice/transcription/providers` - List configured providers and supported modes.
- `POST /api/voice/transcription` - Transcribe a bounded recording.
- `POST /api/voice/transcription/realtime-token` - Mint a short-lived OpenAI, ElevenLabs, or Deepgram credential.

### Push Notifications (`src/web/routes/push.ts`)

- `GET /api/push/vapid-public-key` - Get VAPID public key.
- `POST /api/push/subscribe` - Subscribe to push notifications.
- `DELETE /api/push/subscribe` - Unsubscribe.

### CLI (`src/web/routes/cli.ts`)

- `POST /cli/sessions` - Create/load session.
- `GET /cli/sessions/:id` - Get session by ID.
- `POST /cli/machines` - Create/load machine.
- `GET /cli/machines/:id` - Get machine by ID.

## Socket.IO

See `src/socket/handlers/cli.ts` for event handlers.

Namespace: `/cli`

### Client events (CLI to hub)

- `message` - Send message to session.
- `update-metadata` - Update session metadata.
- `update-state` - Update agent state.
- `session-alive` - Keep session active.
- `session-ready` - Cursor ACP `session/load` (or `newSession`) succeeded; hub defers merge/dedup until this arrives on reopen.
- `session-end` - Mark session ended.
- `session-progress` - What the agent is producing in the running turn (phase, tool, output size), about once a second. The hub stamps it on its own clock and forwards it as the SSE `session-progress` event to the open session's stream only; never stored or replayed.
- `machine-alive` - Keep machine online.
- `rpc-register` - Register RPC handler.
- `rpc-unregister` - Unregister RPC handler.

### Terminal events (web to hub)

- `terminal:create` - Open terminal for session.
- `terminal:write` - Send input.
- `terminal:resize` - Resize dimensions.
- `terminal:close` - Close terminal.

### Hub events (hub to clients)

- `update` - Broadcast session/message updates.
- `rpc-request` - Incoming RPC call.

See `src/socket/rpcRegistry.ts` for RPC routing.

## Telegram Bot

See `src/telegram/bot.ts` for bot implementation.

### Commands

- `/start` - Welcome message with Mini App link.
- `/app` - Open Mini App.

### Features

- Permission request notifications with approve/deny buttons.
- Session ready notifications.
- Deep links to Mini App sessions.

See `src/telegram/callbacks.ts` for button handlers.

## Core Logic

See `src/sync/syncEngine.ts` for the main session/message manager:

- In-memory session cache with versioning.
- Message pagination and retrieval.
- Permission approval/denial.
- RPC method routing via Socket.IO.
- Event publishing to SSE and Telegram.
- Git operations and file search.
- Activity tracking and timeouts.

## Storage

See `src/store/index.ts` for SQLite persistence:

- Sessions with metadata and agent state.
- Messages with pagination support.
- Machines with runner state.
- Todo extraction from messages.
- Users table for Telegram bindings (includes namespace).

Message content is stored via `src/store/contentCodec.ts`: oversized strings
inside agent messages (giant tool output) are head+tail truncated at ingest,
and payloads ≥256 chars are zstd-compressed (TEXT = plaintext JSON, BLOB =
zstd). User prompts are never truncated — queued rows are delivered to the CLI
verbatim.

Maintenance scripts (run with the hub stopped before swapping files):

- `scripts/compact-db.ts` — retroactively truncate + compress + VACUUM an
  existing DB into a new file (the source is only opened read-only).
- `scripts/cleanup-sessions.ts` — bulk-delete sessions by message count, path
  glob, or first-message pattern.

## Source structure

- `src/web/` - HTTP service and routes.
- `src/socket/` - Socket.IO setup and handlers.
- `src/socket/handlers/cli/` - Modular CLI handlers.
- `src/telegram/` - Telegram bot.
- `src/sync/` - Core session/message logic.
- `src/store/` - SQLite persistence.
- `src/sse/` - Server-Sent Events.
- `src/config/` - Configuration loading and generation.
- `src/notifications/` - Push and Telegram notifications.
- `src/visibility/` - Client visibility tracking.

## Security model

Access is controlled by:
- Telegram initData verification plus bound Telegram users (bound via `CLI_API_TOKEN:<namespace>`).
- `CLI_API_TOKEN` base secret for CLI and browser access (namespace is appended by clients).

Transport security depends on HTTPS in front of the hub.

## Build for deployment

From the repo root:

```bash
bun run build:hub
bun run build:web
```

The hub build output is `hub/dist/index.js`, and the web assets are in `web/dist`.

## Networking notes

- Telegram Mini Apps require HTTPS and a public URL. If the hub has no public IP, use Cloudflare Tunnel or Tailscale and set `DUGONG_PUBLIC_URL` to the HTTPS endpoint.
- If the web app is hosted on a different origin, set `CORS_ORIGINS` (or `DUGONG_PUBLIC_URL`) to include that static host origin.

## Standalone web hosting

The web UI can be hosted separately from the hub (for example on GitHub Pages or Cloudflare Pages):

1. Build and deploy `web/dist` from the repo root.
2. Set `CORS_ORIGINS` (or `DUGONG_PUBLIC_URL`) to the static host origin.
3. Open the static site, click the Hub button on the login screen, and enter the dugong hub origin.

Leaving the hub override empty preserves the default same-origin behavior when the hub serves the web assets directly.
