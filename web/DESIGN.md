# dugong web design spec

> **Read this before changing any page, component or style under `web/`.** Take colours, type, sizes, radii, spacing and motion only from here. If you need a value that is not here, change this file first (say why), then the code.
>
> Since 2026-11-11.
> Source: the main screen (task list + session chat), restyled after [8bsite accounting-firm-website-template](https://github.com/8bsite/accounting-firm-website-template) (Swiss: black type on white, one red accent, hairline rules).
> Scope: whole web app. Main screen done; other pages go one at a time (§9) and get a line in §11.

## 0. Why

Before (2026-11-10, `web/src`): 311 hex colours, 64 rgba values, 68 Tailwind palette colours, 23 font sizes (down to 8px), 17 radii, a six-hue status palette and a blue accent.

Hard rule from the owner: **restyle only. No control, option or feature may disappear** (the kanban board was removed on purpose; nothing else).

## 1. Principles

1. Black, white, one red. Red marks what needs a human (review, blocked, a permission request, an error) and the hover of a primary button. Nothing else is red.
2. Hierarchy by weight, size and grey, not by hue.
3. Square boxes, round pills. Boxes (cards, panels, inputs, dialogs) have no radius; buttons and chips are full pills; dots are circles.
4. Lines, not shadows. Structure is a 1px black rule; rows are separated by 1px grey hairlines; floating things get a 1px frame.
5. Few words: no sentences that explain the page; short titles.

## 2. Colour

### 2.1 Palette (`index.css` `:root`, `--p-*`)

| Var | Light | Dark | Used for |
|---|---|---|---|
| `--p-white` | `#ffffff` | `#0b0b0b` (OLED `#000`) | page, dialogs |
| `--p-black` | `#0b0b0b` | `#f5f5f5` | text, rules, primary buttons, selected row |
| `--p-grey-1` | `#f2f2f2` | `#1a1a1a` (OLED `#121212`) | grey surfaces: user message, tool card, code, row hover |
| `--p-grey-2` | `#dadada` | `#333333` (OLED `#2a2a2a`) | hairlines, borders, scrollbar |
| `--p-grey-3` | `#8f8f8f` | `#6b6b6b` | quiet dots, offline |
| `--p-grey-4` | `#6b6b6b` | `#9a9a9a` | secondary text (`--app-hint`) |
| `--p-red` | `#d12a1e` | `#e5483c` | the accent (§1.1), focus ring |

Components use the `--app-*` tokens, which map onto `--p-*`. Colour presets (Settings → Display) still override `--app-*` inline; the default preset is this palette.

### 2.2 Meaning colours (allowed exceptions)

Only where colour encodes data the user reads:
- Diff added/removed backgrounds, git status colours (`--app-diff-*`, `--app-git-*`).
- Warning text `--app-badge-warning-text` (amber): context nearly full, "auto" permission mode. Success text `--app-badge-success-text` (green): only in badges that say "passed/merged".
- Tailwind `red-300…700` are remapped to `--p-red` in `@theme`, so legacy `text-red-*` already is the accent.

### 2.3 Tones for status (task columns, session status)

| Tone | Columns / states | Dot | Heading text |
|---|---|---|---|
| red | review, blocked, permission required, error | `--app-accent` | `--app-accent` |
| black | running (pulsing), ready, online, working (pulsing) | `--app-fg` | `--app-hint` |
| grey | backlog, done, offline | `--p-grey-3` | `--app-hint` |

Source: `components/Tasks/StatusDot.tsx`, `components/AssistantChat/StatusBar.tsx`. The old `--c-*` hue variables are folded onto these tones; don't add new uses.

## 3. Type

- Family: **Host Grotesk** (`@fontsource-variable/host-grotesk`), CJK falls back to PingFang / Noto Sans CJK. Mono: system mono.
- Weights: 400 body, 500 titles, 600 labels and buttons.

| Role | Size / weight / tracking | Class |
|---|---|---|
| Sidebar title | 28px / 500 / -0.04em | inline in `SidebarHeader` |
| Page title | 24px / 500 / -0.025em | `.pw-title` |
| Session title | 17px / 500 / -0.02em | `SessionHeader` |
| Row / body | 15px / 400 / -0.005em | `text-[15px]` |
| Chat | 15px / 1.6 | `--app-chat-font-size` |
| Small body | 13–14px | `text-[13px]`, `text-sm` |
| Label | 12px / 600 / 0 | `.pw-eyebrow`, `text-xs font-semibold` |
| Minimum | 10px (counters only) | — |

## 4. Shape, spacing, shadow

- Radius: `0` for every box (Tailwind `--radius-*` are all 0); `rounded-full` for buttons, chips, dots. No arbitrary `rounded-[Npx]`.
- Hairline `1px var(--app-border)` between rows; rule `1px var(--app-rule)` for structure (sidebar edge, header bottom, composer frame, quote bar).
- Shadows: none. Tailwind `shadow-md…2xl` render as a 1px rule frame; `shadow-sm` is nothing.
- Spacing: Tailwind 4px scale; rows 10px vertical / 12px horizontal; group heading 20px above, 8px below.

## 5. Motion

| Var | Value | Use |
|---|---|---|
| `--ease` | `cubic-bezier(0.7, 0, 0.2, 1)` | sweeps, fills, glides, toggles |
| `--ease-out` | `cubic-bezier(0.25, 1, 0.5, 1)` | things appearing |
| `--dur-fast` | 300ms | colour changes |
| `--dur` | 450ms | sweeps, fills, popovers, panels |
| `--dur-slow` | 700ms | long fades |
| `--ease-rule` | `cubic-bezier(0.76, 0, 0.24, 1)`, 1.1s | hairlines and rulers drawing in |
| `--ease-post` | `cubic-bezier(0.2, 0.7, 0.2, 1)`, 0.9s | content sliding in from a rule |

No overshoot, no scale-on-hover, no press shrink, no blur, no fade-up-on-everything.

Two CSS rules (both bit us once):
- Keyframes move things with `transform`, never the individual `translate`/`scale` properties: those would cancel Tailwind's `-translate-x-1/2` centring.
- The interaction classes (`.pw-sweep`, `.pw-ghost-sweep`, `.pw-row-fill`, `.pw-ledger`, `.pw-plus`, entrances) live in `@layer components`, so utilities on the same element (`fixed`, `absolute`) win over their `position: relative`.

| Effect | How | Class |
|---|---|---|
| Primary button hover | red fill opens from 37% across, 500ms `--ease` | `.pw-sweep` |
| Outline icon button hover | text-colour fill opens, glyph inverts | `.pw-ghost-sweep` |
| Row hover | grey wash rises from the bottom, `--dur` `--ease` | `.pw-row-fill` |
| Selected row | black bar glides between rows, `--dur` `--ease` | `.pw-highlight` |
| Text link hover | standing 1px underline, grey fill rises behind | `.pw-underline` |
| Expand / collapse | plus turns into minus, 350ms `--ease` | `.pw-plus` |
| Popover / menu in | fade + 6px up, `--dur` `--ease-out` | `.pw-pop`, radix popper |
| Focus | 2px red outline, 2px offset | `:focus-visible` |
| Ledger row appears | its top hairline draws left→right, 60ms stagger by `--i` | `.pw-ledger` |
| Rule draws | horizontal `.pw-rule-in`, vertical `.pw-rule-down` | template `motion-rule`, `op-draw` |
| Slide from a rule | ∓36–44px → 0 | `.pw-post-in` (`--post-from`) |
| Lifecycle ruler | red fill + marker draw to the current step on open | template "month" ruler |
| Running rule | while the agent works: a black segment (28% wide) crosses a 1px grey hairline above the composer status line, 1.8s `--ease-rule`, looping; stops while a permission request waits. The only loop besides the pulsing dot | `.pw-running-rule` |

## 6. Components

| Component | Look | Template source | Code |
|---|---|---|---|
| Settings choice | 1px grey pill, 13px; selected = black fill, white text | — | `HappyComposer.tsx` `SettingsChoices` |
| Primary button | black pill, white 13–15px/600 text, `.pw-sweep` | `.m-btn`, `.m-btn-3` | `components/ui/button.tsx` `default` |
| Outline button | 1px black pill, `.pw-ghost-sweep` | `.m-icon` | `button.tsx` `outline` |
| Round action (`+`) | 36px black circle, `.pw-sweep` | `.m-btn-3` | `router.tsx` |
| Icon toggle | 32px circle, grey glyph; active = black fill | — | `SessionHeader.tsx` `headerToggleClass` |
| Select (user picker) | no box, 1px black underline, 15px | `.m-field__input` | `TaskSwitcher.tsx` |
| Ledger row | hairline above, 15px title, dot left, controls right in 12px/600 grey | services ledger | `TaskSwitcher.tsx` |
| Group heading | 12px/600 label + grey count | column heads | `TaskSwitcher.tsx` |
| Composer | square box, 1px black frame, red frame on focus | `.m-surface-2` | `HappyComposer.tsx` |
| User message | grey square block | `.m-surface` | `--app-chat-user-bg` |
| Tool card | grey square block | `.m-surface` | `ToolCard.tsx` |
| First-use tip | 1px black frame, red 12px label, black pill "Got it" | — | `Fue.tsx` |
| Logo mark | black disc, dugong's three bars in white/red/white | nav mark | `SidebarHeader.tsx` `DugongMark` |
| Task row controls | column select + ⓘ hidden until hover on pointer devices, overlaid on the title's end; always shown on touch and on the open row | — | `TaskSwitcher.tsx` |
| Tool call row | `+` · name · mono gist · status · duration on hairlines; opens in place to times, input, result | FAQ `<details>` + services ledger | `ToolCard/ToolCard.tsx`, `ToolGroupCard.tsx`, `ledger.ts` |
| Lifecycle ruler | Backlog→Done baseline with ticks, red fill/marker at current step; blocked = red label under Running | "A month on the books" | `Tasks/TaskDetail.tsx` `LifecycleRuler` |
| Field | 12px/600 label above, no box, 1px bottom border, 17px text | `.m-field` | `LoginPrompt.tsx` |
| Assistant icon | speech bubble (no sparkles anywhere) | — | `Assistant/icons.tsx` |
| Star button | in the header the pill needs ≥380px of room (container query), narrower gets a plain ☆ icon like its neighbours (under 320px the header icons drop their gaps and half their padding to fit); 1px black pill `☆ Star │ n`, `.pw-ghost-sweep`; star outline draws in, fills red on hover; count rolls up once; no count when the hub can't reach GitHub | GitHub-stars buttons (ReUI, shadcn.io) | `GitHubStar.tsx` |
| Star invite | under the sidebar header once, a week after the first task: black top rule draws in, red 12px label, black pill + grey text button; either retires it | Docusaurus announcement bar | `GitHubStar.tsx` `StarInvite` |

### 6.1 Charts (2026-12-23, owner asked for data views on the dispatch page)

ECharts, SVG renderer, always through `components/charts/EChart.tsx`; colours come from the page tokens at draw time (`chartTheme.ts`), never from an ECharts theme.

- Series are told apart by tone and texture, not hue: solid black, 45° hatch, outline, then grey. Red only for what waits for a person.
- This period is a solid black line or dot, the one before a dashed grey line or hollow dot.
- Marks are thin: 2px lines, 5–11px bars, 1px grey rails; no gradients, shadows, rounded bars or 3D. Direct labels before legends.
- Tooltip: black box, white 12px text, no radius, no shadow. The charts sit in 1px grey frames under a 1px black rule.
- Updates move from the old values in 450ms (`--dur`), first draw 700ms, ease in-out; none with reduced motion.
- A click filters the list below; the same click again, or the filter's chip, lifts it.

## 7. Layout

- Light by default; dark and OLED are the same design inverted.
- Desktop: sidebar (task list) | 1px black rule | session. Session header ends with a 1px black rule.
- Phone: the task list is the home screen; the session opens full screen.

## 8. Words

- No sentences explaining how to use a page; one word where one word works.
- No greetings, no reassurance ("That is fine", "nothing was lost"), no exclamation marks; sentence case for labels.
- Keep: consequences, warnings, security notes, recovery commands, limits.
- Chinese: no 您, no ！, 请 only for a real request; terms: 任务, 会话, 智能体, 暂存清单.
- Errors are red text; warnings amber text; never a tinted box or a coloured side bar.

## 9. Migration

1. Tokens live in `src/index.css` (`--p-*` palette, `--app-*` roles, motion vars). Done.
2. Replace hard-coded hex / Tailwind hues / arbitrary radii page by page with tokens.
3. Order: main screen → menus and dialogs (new task, task detail, session actions) → files / terminal → settings → assistant panel → login / share.
4. Each page: list kept / removed / changed controls for the owner. **Removed must be empty.**
5. Last: add a lint that flags hex colours, `rounded-[…]`, Tailwind hue classes and font sizes under 10px in `src/**/*.tsx`.

## 10. Open

- ~~Login page blobs and bouncy letters~~ — replaced 2026-11-11 by the template opening.
- Template pieces not used yet: full-screen Menu overlay (could replace the sidebar's icon cluster), red closing rings (could show context usage), sticky stacking sheets, quote weight-on-read.
- README screenshots still show the board.
- Shiki code highlighting is still full colour (changing it means regenerating chat fixtures).
- Some strings are still hard-coded English (terminal page, queued bar, diff summary, iOS install steps).
- `Button` variants `secondary` and `outline` now look alike; merge later.

## 11. Progress

| Page | Route | Status |
|---|---|---|
| Global tokens | all | Done 2026-11-11: palette, Host Grotesk, square radii, no shadows, template motion. Tailwind red remapped to accent. |
| Board | `/board` | Removed 2026-11-10 (owner's decision). PR status moved into task detail. |
| Main screen: task list | `/sessions` | Done 2026-11-11. Kept: user picker, archived toggle, per-row column select and ⓘ, pending count, gliding selection. Changed: six hues → three tones; rows on hairlines; selected row black. Removed: none. |
| Main screen: session header + composer | `/sessions/$id` | Done 2026-11-11. Kept: every header toggle and composer control. Changed: status bar colours → three tones; scratchlist mode amber → red; FUE tips amber → framed/red. Removed: none. |
| Task detail | panel | Done 2026-11-11. Added lifecycle ruler; metadata, PR and runs as ledger rows; pill buttons. Removed: none. |
| Chat tool calls | `/sessions/$id` | Done 2026-11-11. Grey cards → hairline rows with `+`/`−`; timestamps moved into the opened row; clicking a row opens it in place (the details dialog still opens from previews and group children). Removed: none. |
| Task list rows | `/sessions` | 2026-11-11: hairlines draw in; per-row controls on hover (pointer devices). |
| New-task dialog, session menu, rename/export/import/share dialogs, workspace users, toasts, lightbox | dialogs | Done 2026-11-11. Underline fields, pill buttons, 1px frames; dialogs centred without blur. Removed: none. |
| Interface copy (en + zh) | all | Done 2026-11-11: ~190 strings shortened, board wording gone, 8 unused subtitle keys deleted. |
| Files, file, terminal, browse | `/sessions/$id/files`, `/file`, `/terminal`, `/browse` | Done 2026-11-11. Text tabs, hairline rows, three-tone dots; file icons grey. Removed: none. |
| Settings | `/settings/*` | Done 2026-11-11. Ledger rows, page subtitles dropped (facts moved to section hints), square swatches, black switch. Removed: none. |
| Assistant panel | side panel | Done 2026-11-11. Text tabs with underline, ledger memory/questions, no tinted chips. Removed: none. |
| Login | `/` | Done 2026-11-11. Template opening: rule draws down, "pit | wall" hung on it, field-style token input, pill button. Removed: blobs, pill badge, bouncy letters (decoration only). |
| Share | `/share` | Done 2026-11-11 (ledger picker, pills). |
| Banners (offline, reconnecting, syncing, PWA, runner skew, cursor migration) | global | Done 2026-11-11. Black or grey strips, amber text for warnings, no fills. |
| Composer session settings | `/sessions/$id` | 2026-11-24 (owner's decision). The gear sheet is the one entry for model, effort, permission and the Codex/Copilot extras, on desktop and phone; it stays open across picks. Options are pill rows (selected = black fill) under 12px/600 group labels on hairlines. Removed: the separate model / effort / permission buttons beside the gear (and their toolbar-layout entries). 2026-11-26 (owner asked for versions on the choices): Claude pills take Claude Code's own names from the machine ("Default · Opus 5.5", "Opus 5.5 1M"); an alias the machine does not offer is a greyed, unpickable pill, explained in one hint-grey line under the group. The group label's hint-grey "当前：claude-opus-5-5" note appears only when the model the agent reported is not the one the selected pill names. 2026-12-13 (owner: a session Opus 5.5 refused could not switch to Opus 5): the other versions Claude Code lists (Opus 5, Sonnet 5, Opus 4.8, ...) follow as a second pill row under a 12px hint-grey "其他版本" label, as Pi groups its providers; the new-session model select lists them in an optgroup. 2026-12-14 (owner: the web's models must follow each CLI by itself): with the machine's list in, the Claude pills are exactly that list in Claude Code's order, plus a 1M pill after each opus/sonnet/fable alias; "其他版本" holds what Claude Code itself files as older versions. agy's session sheet shows the machine's agy list, as its new-session dialog does. Built-in lists only stand in until a machine answers. Removed: the greyed pill for an alias the machine does not offer (it is simply absent); a greyed pill remains only for a current model the machine lacks. |
| Composer turn line | `/sessions/$id` | 2026-12-03 (owner picked B of three mocks). While the agent works: running rule above the status line; the status line reads `36s · running Bash 18s` in 13px/600 black, char count grey (wider screens only); the random filler word is hidden. Removed: none. |
| Star on GitHub | `/sessions` sidebar | 2026-11-27 (owner picked from a live demo). Star pill with the hub-cached count in the header and in Settings → About; one-time invite above the task list a week after the first task. Removed: none. |
| Problem reports | dialog, `/settings/bug-reports` | 2026-12-16 (new). Report form = the composer's box and attachment pieces (`FileDropZone`, `ImageAttachmentTile`: paperclip, paste, drop, same tiles and viewer), underline fields, `.pw-plus` folds, pill buttons. Report list = ledger rows with `.pw-row-fill`, `.pw-plus`, three-tone dots (red: awaiting deploy, cannot reproduce; black pulsing: triaging, reproducing, fixing; grey: done). Entry points: bug icon in the sidebar header (FUE dot), session ⋯ menu, `.pw-underline` "报告" on send errors and the reconnecting banner. |
| dugong 2.0 lanes and hub feedback | `/sessions`, `/sessions/$id` | 2026-12-16 (plan in `docs/dugong-2.0/frontend-changes.html`). Pilot users only (`WorkspaceUser.pilot`): the task list groups by lane instead of column (需要你 / 审阅中 / 在干活 / 可合并 / 已完成), same group headings, 需要你 red; after the title a 12px/600 status note in hint grey (red for a PR problem waiting on a person), hidden while the row controls show. Hub-sent messages (CI / conflict / review feedback) sit left in a 1px rule frame with a 1px pill label "自动 · …", not in the grey user block. Removed: none; everyone else keeps the column groups. |
| dugong 2.0 automatic review on the card | task detail (ⓘ) | 2026-12-16. Pilot cards only (nothing renders without a review): under the PR section, a "自动审" section in the existing ledger rows: first row model as label, commit, verdict (重大 n in red, else 无重大; 次要 n in grey), earlier reviews count, then the summary; one row per finding with 重大 (red) / 次要 (grey) as label, title 13px/500, `file:line` in 12px mono grey, the reason below. The heading turns red only when there is a major finding. Chat label "自动 · 自动审" for findings sent back to the agent. Removed: none. |
| dugong 2.0 trust dashboard | `/settings/trust` | 2026-12-17 (new). Pilot users only (`WorkspaceUser.pilot`): nav item in Settings with pulsing FUE dot (`useFue('trust-dashboard')`, dismissed on open); 7d/30d/all pill selector + Refresh pill; 4 monochrome KPI ledger blocks (`.pw-ledger` + `.pw-title tabular-nums`; rework turns red only when tasks hit the limit); Breakdown and By repository ledger sections. Non-pilot users see a single pilot-only row and make no API request. Removed: none. |
| dugong 2.0 handoff + correction streamline | `/sessions/$id` | 2026-12-18 (owner's feedback). Default handoff banner shows one verdict line, attention (`?`/`✗`) checks, screenshots and evidence; full changes, passed checks and `Diff v1` fold behind `Changes & details (n)`. Footer actions collapse to a binary choice (primary Accept/Merge pill + 1px framed `▾` secondary menu + `Send back…`). `Mark as correction` attaches to `Send back…` (inline checkbox + post-reject strip) and moves out of the message row into a compact `···` popover menu. Removed: none. |
| dugong 2.0 team & personal skill repos (F9) | `/settings/skills` | 2026-12-18 (new). Nav item with pulsing FUE dot (`useFue('skill-repos')`, dismissed on open). Two ledger sections: Team repositories (shared across namespace, with one-click `obra/superpowers` form preset) and Personal repositories (strictly isolated per active `WorkspaceUser`). Underline form fields, pill actions (Sync / Enable-Disable / Remove), expandable skill preview rows, red error text on sync failure. Composer `$` autocomplete tags synced skills with Personal / Team source labels. Removed: none. |
| dugong 2.0 proactive lesson hint | `/sessions/$id` | 2026-12-19 (owner's feedback). Recent pilot user messages that look like corrections/conventions show a compact 1px-framed pill (`沉淀经验` / `Save lesson` + `×` dismiss, `data-hapi-share-action="true"`) beside the message action strip; clicking opens the tier-suggestion dialog and hides once saved or dismissed. Chinese copy uses `沉淀经验` across the hint, overflow menu, dialog, and handoff send-back checkbox. Removed: none. |
| dugong 2.0 merge & deploy feedback | `/sessions/$id` | 2026-12-19 (owner's feedback). Clicking Merge & deploy now fires a global Toast linking to `/settings/bug-reports` (12s when deploy was skipped so switching sessions never loses the warning) and adds an outline `查看部署` / `View deploys` pill on the inline post-merge strip. Removed: none. |
| dugong 2.0 one-click lesson bookmark & compact dialog | `/sessions/$id` | 2026-12-19 (owner's feedback). Replaced the single-item `···` overflow popover with a direct one-click monochrome `BookmarkIcon` button in the message action row (hidden on short `<6`-char replies and suppressed when the proactive `沉淀经验` pill already shows). Compacted `MarkCorrectionDialog` (`max-w-lg`) to a single-row 4-tier pill selector + left-ruled preview block + `+ 微调内容与范围` folded editor (auto-expanded only on fallback). Removed: the redundant `···` popover wrapper. |
| dugong 2.0 skill refinement destination picker | `/sessions/$id` | 2026-12-20 (owner's feedback). When the `Skill` tier is selected in `MarkCorrectionDialog` and the user has writable synced skill repositories, shows a single hairline-underlined destination select grouped into "Refine existing skill" and "Create new skill" (pre-selected from model/fallback match), opening a standard PR worktree card in that skill repo and auto-syncing the skill repo after merge. Removed: none. |
| dugong 2.0 pilot sidebar two-line progress & detail-only column switch | `/sessions` | 2026-12-20 (owner's feedback). In pilot lane mode, cards carrying self-reported progress, PR notes, or evidence badges render metadata on a second indented line (aligned with the title, right-aligned tabular percent) while plain cards stay single-line; the legacy inline column `<select>` is omitted on pilot lane rows so titles never collide with controls (column moves stay in the `ⓘ` detail panel). Classic non-pilot column mode is unchanged. Removed: inline column `<select>` on pilot lane rows. |
| dugong 2.0 persistent-sidebar Console & slimmed grouped Settings | `/console/*`, `/settings/*` | 2026-12-20 (owner's feedback). Separates high-frequency operations (Overview, Usage, Trust, Skills, Machines, Deploys & Reports, and interactive Verification Feature Map) into `/console/*` rendered in the right pane beside the persistent left task sidebar (toggled via a monochrome icon in `SidebarHeader`, with full-pill tabs and a `Preferences` outline button). Slims `/settings` to two grouped sections (`Preferences` and `System & connections`) plus an `Open Console` link; legacy `/settings/*` URLs redirect cleanly to `/console/*`. Removed: operational tabs duplicated inside `/settings` nav. |
| dugong 2.0 Review Inbox in Console (F13) | `/console/inbox` | 2026-12-20 (owner's feedback). Adds a pilot-only risk-ranked review queue inside Console with filter pills (`All`, `High risk`, `In review`, `Mergeable`), small monochrome/red risk tags (no row colour washes), inline quick merge/accept actions, and low-risk-only checkboxes for sequential batch merge/accept. Shows live count on the `Inbox` tab pill. Removed: none. |
| dugong 2.0 Lesson Ledger in Trust (F7 + F12) | `/console/trust` | 2026-12-20 (owner's feedback). Adds a `Lesson ledger` section to the pilot Trust view summarizing total applied lessons, repo-level share (rules/skills/repo guides vs memory), tier breakdown, and recent entries with live PR/task landing status pills (clicking task-backed entries opens that card's session). Removed: none. |
| dugong 2.0 Event Triggers Console Tab (F10) | `/console/triggers` | 2026-12-20 (owner's request). Adds a pilot-only, default-namespace `Triggers` tab inside Console for configuring intranet-safe GitHub polling rules (labeled issues & main-branch CI failures) with quick workdir chips, backlog/auto-start mode pills, manual "Check now" polling, and clickable recent-event rows jumping into spawned sessions. Removed: none. |
| dugong 2.0 Weekly Gardener Console Tab (F11) | `/console/gardener` | 2026-12-20 (owner's request). Adds a pilot-only `Gardener` tab inside Console for periodic zero-token repository hygiene scans (`ast-grep`, broken doc/feature-map refs, reclaimable worktrees, repo feedback memories, stale cards) with week-over-week new/resolved deltas and 1-click backlog cleanup card spawning. Removed: none. |
| Sidebar header responsive fit guard | `/sessions`, `/console` | 2026-12-20 (owner's bug report — `+` overflowed sidebar right border at narrow widths). Removed empty flex spacer in `SidebarHeader`, gated decorative GitHub Star icon to `@[380px]` / pill to `@[450px]`, and added two-tier `@container sidebar (<380px / <330px)` compaction so all header actions fit inside `300px..600px` with zero horizontal overflow in both CJK and English. Rule going forward: every change to narrow fixed-width bars (`SidebarHeader`, sidebar rows) must be checked in Chromium for `scrollWidth <= clientWidth` and `lastChild.right <= container.right` across `minWidth..defaultWidth`. Removed: `<380px` GitHub Star icon (still in Settings -> About). |
| Stale chunk auto-recovery & router error boundary | All routes | 2026-12-20 (owner's bug report — clicking `ⓘ` after a deploy hit deleted lazy chunk hash and showed raw `Something went wrong!`). Added `RouteErrorFallback` as router `defaultErrorComponent` + `chunkReload` helper that activates any waiting service worker (`SKIP_WAITING`) and reloads once per 15s cooldown on dynamic-import chunk failures, falling back to a localized monochrome recovery panel on repeated failures or runtime errors. Removed: TanStack Router raw English default error screen. |
| Console 4-section scenario redesign | `/console/*` | 2026-12-20 (owner's feedback — 10 flat console tabs felt like a jargon-heavy grab bag with unclear use cases, and the dugong-only Feature Map did not belong in a user-facing console). Consolidated top-level Console tabs from 10 to 4 scenario sections (`Dispatch`, `Automation`, `Skills & Lessons`, `System`) with plain-language lead copy, conditional system alerts, project-grouped task panorama + actionable queue in Dispatch, 3 plain-language scenario cards + unified active list in Automation, combined Skills + Lesson Ledger + grounded 30d trends in Skills & Lessons, and sub-pills for System ops. Removed: top-level `/console/map` tab (`virtual:verify-feature-map`) and separate `/console/inbox` tab (redirected into `/console`). |
| Console & task GUI QA polish | `/console/*`, `/sessions` | 2026-12-20 (pre-acceptance Chromium GUI audit). Wrapped Console header into 2 rows below `sm` so all 4 top tabs fit cleanly at `390px` with zero clipping; wired `TaskDetailPanel` in Console Dispatch so sessionless cards open their detail drawer (with explicit `Details` pill); added red `Blocked` note on pilot `needs-you` blocked cards; hid irrelevant `Base ref` input in `NewTaskDialog` when `isolation === 'simple'`; localized Gardener finding titles + added missing `common.cancel` / `common.loading` / `chat.sendError.aborted` keys guarded by `staticKeys.test.ts`. Removed: disabled `Base ref` input under direct-directory mode. |
| Machines skipped worktree detail & force-clean | `/console/machines` | 2026-12-20 (owner's bug report — safe cleanup left dirty/unmerged finished worktrees invisible and unactionable). When safe cleanup skips finished worktrees, renders an inline 0px hairline checklist under the machine row showing each skipped task, branch/short path, and reason pill (`Dirty` in red outline, `Unmerged` in grey), with select-all + two-step inline confirmation for explicit force-removal (preserving unmerged local git branches). Removed: none. |
| Problem reports direct sidebar & admin console | `/sessions`, `/console`, `/console/reports` | 2026-12-21 (owner's decision — problem reports should sit directly in the reporter's left sidebar and show hub-wide progress in the admin Console rather than under Settings). Adds a conditional `My reports` ledger section in `TaskSwitcher` (hidden when empty; active items expanded right after active tasks, settled-only items collapsed at the bottom; status tones on 6px dots only, red only when reporter input is needed) opening a right-side `BugReportDetailPanel` drawer with 4-step progress, timeline, and follow-up reply. Adds an admin-only top-level `Reports` Console tab (`/console/reports`) with red attention badge, 4 monochrome KPI ledger blocks, status filter pills, inline triage/reply/deploy controls, plus a Dispatch progress summary section and live `bug-reports-updated` SSE invalidation. Keeps `/settings/bug-reports` and `/console/deploy` as role-aware redirects. Removed: `Feedback & updates` sub-tab tucked under Console System. |
| Session hand-off / clone to new agent | `SessionActionMenu`, `SessionHandoffDialog` | 2026-12-21 (new). Adds `Hand off to agent` (`转交新智能体`) in `SessionActionMenu` (session header & list) opening a 0px-framed `SessionHandoffDialog` with target agent pills (`CREATABLE_AGENT_FLAVORS`), underline model/machine selects, permission mode pills, optional follow-up instruction, and hairline checkboxes for tool summaries and scratchlist notes. Exports the conversation on the hub, spawns a fresh session of the chosen agent in the same working directory, delivers the handover prompt, and navigates to it. Removed: none. |
| Task detail quick card + full drawer | `TaskDetail` (`ⓘ`) | 2026-12-22 (owner's feedback — clicking `ⓘ` buried frequent controls under long opening prompts and technical metadata). Two-stage progressive disclosure: clicking `ⓘ` opens a centered 0px-framed quick card (`max-w-md`, `.pw-pop`) surfacing pending requests, errors, Type (`Task` / `Conversation`), Status, Permissions, Progress, PR summary, and core lifecycle actions above a `.pw-row-fill` `Full technical details →` row that expands into the right-side technical drawer (`.pw-panel-in`, `← Back`) containing the lifecycle ruler, full path/branch/worktree ledger, prompt, automatic review, memories, run history, schedule editor, and PR actions. Removed: none. |
| Sidebar task vs conversation kind icons & live deploy progress | `TaskSwitcher`, `DeployRunList` | 2026-12-22 (owner picked Option B1 from live demo). Adds a 14px monochrome geometric icon between `StatusDot` and the title on every sidebar row: solid ink (`--app-fg`) speech bubble for `conversation` and subtle grey (`--p-grey-3`) git-PR branch icon for `task` (both invert cleanly on the black selected bar, with localized kind tooltip). Also surfaces the active deploy step and live wait detail directly in `DeployRunList` (row subtitle + expanded body) instead of hiding them inside `+ Details`. Removed: none. |
| Machines worktree one-click disposition (Option 3) | `/console/machines`, `/settings/machines` | 2026-12-22 (owner picked Option 3 from live demo). Protects shared worktrees held by active/in-review successor cards from cleanup, and upgrades the skipped-worktree checklist with monochrome status/stale (`7d+`) filter pills, one-click `Select all stale`, per-row `Commit & push` / `Push & open PR` primary pill + `Discard & archive` red outline pill (inline confirm) + 0px-framed `⋯` overflow (`View changed files`, `Archive only`, `Open session`), and matching batch footer pills. Removed: none. |
| Machines auto-archive toggle & archived-chat read-only lock | `/console/machines`, `/sessions/$id` | 2026-12-22 (owner picked sections 2 & 3 from live demo). Adds a default-checked monochrome `Archive tasks after cleanup` checkbox beside the Machines cleanup pill (`Clean up & archive` when checked) so cleaned finished worktrees archive their cards in one click. Replaces the composer on archived tasks with a 0px hairline-topped `--app-subtle-bg` read-only strip + solid black `Unarchive task` pill (and suppresses the auto-resume banner / send actions) until the card is restored. Removed: none. |
| Console deduplication & single-focus deploy bar (Option B) | `/console/*`, `DeployRunList` | 2026-12-22 (owner picked Option B from live demo). Keeps the 5 top-level Console sections (`Dispatch`, `Reports & Deploys`, `Automation`, `Skills & Lessons`, `System`), removes duplicated inline `DeployRunList`/`BugReportList` from Dispatch (leaving a single hairline summary strip linking to `Reports & Deploys`), drops the two redundant `Overview` shell sub-tabs under Automation and Skills & Lessons (redirecting directly to `Triggers`/`Gardener` and `Skills`/`Trust`), and streamlines `DeployRunList` into a single-focus 0px command strip (unified `Deploy` button on ready, `Retry check` + `Ask agent to fix` + `Dismiss` with inline error excerpt on failed/rolled-back) plus a collapsible `Deploy history (n)` ledger. Removed: redundant shell overview sub-tabs and duplicated Dispatch report lists (all features remain reachable). |
| Console session window & own top bar | `/console` | 2026-12-23 (owner picked variant E over five live-demo rounds). A card under `等你处理` or the new `在干活` list opens its conversation in place of its row: 1px `--app-fg` frame, black title bar (caption + title, ⓘ details, `打开完整会话`, collapse), as tall as the visible page, thread scrolling inside and composer fixed. Folds itself only after a send, answer, accept, send-back or merge succeeded. The task sidebar is hidden inside the console (kept on `/sessions/$id`); its assistant, problem-report, browse, new-task and user-picker controls moved to the console's top bar. Conversation cards between rounds read `等你回复` instead of `无证据`. Removed: none; the GitHub star stays in the sidebar and Settings → About. |
| Console: dispatch | `/console` | 2026-12-23 (owner picked from live demos). Added: chart strip above the list (needs you, hours per day, breakdown) and below it (matrix, busy or waiting, flow), All users for admins at the bottom; both hide behind one button. Changed: the single system alert is now one row per problem, three shown and the rest named on a fold line; Working is one line until opened. Removed: none. |
| Console: dispatch, Settings: usage | `/console`, `/settings/usage` | 2026-12-23. Added: a quiet text button 不再提醒 on sign-in alerts, undone on the usage page; the last good quota with its age when a reading fails. Changed: failed readings are tried again every 3 minutes. Removed: none. |
| Goals | `/sessions`, `/sessions/goals/$goalId`, `/console` | 2026-12-24 (owner picked sidebar A and dispatch 甲 from live demos). Pilot only. Sidebar: a 目标 group above the lanes; one ledger row per live goal (target icon, title, 12px/600 state note, red when it waits on the person, `done/total`), a 1px grey rule under it with a black done share, and only the cards running or waiting on the person indented below; the goal's other cards leave the lanes. Goal page: eyebrow state, `.pw-title`, done count and pause reason, pill actions, a tick ruler (done filled, current ringed, red when waiting or paused), card ledger rows with the done rule in grey; waiting cards edit in place with underline fields, ↑ ↓ × round icon buttons and a pill Save. Dispatch: a 目标 section above 等你处理, one `+`/`−` row per goal with 3px segments per card, the action it waits for at the row's end, and the card list when opened; inbox rows of goal cards carry a 1px pill `goal · 目标 n/m` and what finishing them starts. Removed: none. |
| Personal assistant Weixin channel | `AssistantPanel`, `/settings/weixin` | 2026-12-25 (owner confirmed live demo). Adds a monochrome outline pill in `AssistantPanel` header (with `useFue('weixin-assistant-channel')` pulsing dot until engaged, red status dot when unactivated or expired) opening a 0px-framed `WeixinChannelDialog` for QR scanning, pairing code verification, activation status, and quick alert toggles, plus a full `/settings/weixin` page under Settings → System & connections for quiet hours, cooldown, and daily proactive cap. Removed: none. |
| Goals agy lead & simple directory mode | `NewTaskDialog`, `/sessions/goals/$goalId`, `DispatchGoals` | 2026-12-25 (owner's request). Unhides the underline `Agent` select in `NewTaskDialog` Goal mode (`Claude` / `Antigravity`), adds a two-column underline `Model` + `Card isolation` (`Git worktree` / `Run in place`) row with live machine model loading and non-Git `simple` auto-selection hint, and surfaces `Direct dir` and lead agent/model metadata in the `GoalPage` header and `DispatchGoals` row. Removed: none. |
| Simplified NewTaskDialog, auto machine & cross-device preferences | `NewTaskDialog` | 2026-12-28 (P1+P3). Default view surfaces mode toggle (pilot), `Cmd/Ctrl+Enter` prompt box, working directory with recent-project quick pills, and one hairline summary strip (`<machine> (auto) · agent · isolation · permission`) with a `More options ▾` fold that keeps every existing advanced control reachable (machine, agent, model, permissions + risk hint, isolation + base ref, title, task/conversation kind, adopt session). Default primary CTA is `Create & start` (`start: true`) paired with outline `Save to backlog` (`start: false`), removing the redundant immediate-start checkbox row. Removed: none (only the checkbox row replaced by explicit primary/secondary actions). |
| Zero-config Automation (Triggers & Gardener repo auto-discovery) | `/console/triggers`, `/console/gardener` | 2026-12-28 (P2). Discovers Git repositories under the active user's workspace paths (read-only `.git/config`, worktree `.git` pointers, PR-URL fallback, and remote machine directory probes). Triggers opens with project-directory pills that auto-fill `workdir` + `owner/repo` (manual repo URL input appears only when undetected or via the escape hatch), removes the manual poll-interval selector in favour of the backend default, and folds name/agent/machine/prompt template into a native `<details>` + `.pw-plus` strip (`Auto machine · agy`). Gardener surfaces unconfigured discovered repositories with one-click `Enable scans` buttons using sensible defaults, while keeping manual directory add + cadence/mode/agent/machine controls behind a native `<details>` + `.pw-plus` fold. Removed: poll-interval seconds selector on trigger creation (backend default applies). |
| Gardener GUI regression check (`gui_regression`) | `/console/gardener` | 2026-12-28 (P2). Adds 6th check pill (`GUI regression` / `GUI 回归`): omitted when `skipped` (zero noise for repos without a regression suite), monochrome `✓` when clean, red-accent pill + 6px red dot on `issues`/`error`. Failing rows show red error summary, 0px-radius 1px-framed inline screenshot thumbnails (fetched via authenticated screenshot route, opening full image in a new tab), and clickable `Open repair card` pill buttons linking straight to auto-linked/created backlog cards or sessions. Removed: none. |
| Proactive assistant proposals & pulse notices | `AssistantPanel`, `AssistantQuestionsTab`, `UserMessage` | 2026-12-31. Adds monochrome 0px-framed `Proposals` (`副主厨建议`) ledger section above open questions in `AssistantQuestionsTab` (combined badge count on the tab): 1px hairlines, single red accent only on `urgent` dot/label or failed outcomes, square monochrome action preview strip, pill `Approve & run` (`.pw-sweep`) / `Dismiss` (`.pw-ghost-sweep`) controls, and settled execution result lines. Proactive pulse messages (`[dugong:proactive-pulse]`) render as centered quiet pill system notices in chat instead of user bubbles. Removed: none. |
| Gardener test hygiene check (`test_hygiene`) | `/console/gardener` | 2026-12-31. Adds 7th zero-config check pill (`Tests` / `测试质量`) using the existing monochrome Gardener pill style; omitted when `skipped` (repos without tests), surfaces dead test-only exports, fragmented suites, oversized DSL candidates, and structural test smell hotspots via existing finding rows and cleanup-card spawning. Removed: none. |
| Console zero-drilldown command center & un-PR commits bar | `/console`, `/sessions/$id` | 2026-12-31. Adds monochrome 4-cell Global Run Pulse bar (running/capacity slots with disk/quota indicators, expandable FIFO queue with one-click cancel, total decisions, clickable stalled/quota-auth alert filter), inline proactive sous-chef proposal approval/rejection with structured feedback, zero-drilldown inbox rows (change summary, evidence/questions, auto-review verdict, inline permission allow/deny, inline send-back, and serial safe batch merge via `/api/tasks/batch-merge` with conflict-requeued feedback), proposal count sync on Console & header badges, and an un-PR worktree commits bar (`One-click Open PR`) in `TaskHandoffBanner` even after a settled round. Removed: none. |
| Multi-platform personal assistant IM channels | `AssistantPanel`, `/settings/connections` | 2026-12-31. Extends the personal assistant channel dialog and Settings → Connections with a monochrome full-pill platform switcher (`Weixin`, `Feishu`, `QQ`, `DingTalk`), underline credential fields, mode/region pills (`Feishu`/`Lark`, `QQ Official Bot`/`OneBot v11`), and the shared folded anti-spam guardrails ledger. Header pill summarizes connected platform or count (`Channels · n`). Removed: none. |
