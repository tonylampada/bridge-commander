# Bridge Commander — Conceptual API (DNA)

> This IS the spec the implementation follows. A disagreement between this document and
> the code is a bug in one of them — change deliberately, never let them drift.

Bridge Commander is an agent-orchestration **harness** whose control surface is a kanban board.
The captain pilots N **lieutenants** — orchestrator agents, one tmux session each, shown as a
horizontal lane above the columns — and every unit of work is a card owned by exactly one
lieutenant. Lieutenants never implement; they delegate each started card to a **worker**
(one fresh agent, one tmux window, one isolated worktree). The server is not a mirror of
anything: it IS the harness — it spawns sessions, delivers messages, supervises workers,
watches PRs. Board state on disk is the canonical state of the world.

Lineage: UI and board mechanics evolve from [bridge](https://github.com/tonylampada/claudegoodies);
orchestration doctrine distills firstmate. New project — inspiration, not reuse.

**Altitude.** This document describes what the system DOES — capabilities a PM would name.
Presentation (how things are shown: viewers, panes, bars, colors, board title/meta), transport
and plumbing (polling, hooks, sidecars, state-dir layout, migrations), per-user read markers,
and tuning knobs (TTLs, intervals, TTS voices) live BELOW the conceptual line: they change
freely without a DNA mutation. The test: if a PM describing the product wouldn't say it, it's
below the line.

**Structure.** This project keeps its DNA deliberately single-file: no `entities.md` Level 2
until the entity detail genuinely hurts at this altitude. Implementation-side record fields
(worker lifecycle flags and the like) stay below the line.

## The board

One board per **workspace** (the directory where the skill was initialized; holds state in
`.bridge-commander/`, config, shared memory, and cloned projects). Fixed column frame:

📋 Backlog → 🔨 Working → 👀 Your review → 🤝 Peer review

No Done: cards leave by archive (merge = `merged`; dismissal = `killed`).
Working means the task is unfinished and SHOULD have a live worker on it; the doors in are
`card.start`, which spawns that worker atomically, and `worker.send` reopening a done-but-alive
worker for a new turn — that second door is open only WHILE the card is still in Working, since
the handoff out of it ends the worker, with the one exception the handoff itself makes: a
`keep_worktree: true` card keeps its worker through the move, and a send reopens it in place. Lieutenant lane sits above the columns; each lieutenant has a color,
and its cards carry that color stripe.

## Entities

| Entity | Description |
|---|---|
| Workspace | The deployment unit: board state, config (port), shared memory, project clones. Independent of every other workspace |
| Project | A repo registered in the workspace: `{name, path, source}`. No delivery mode — how finished work leaves the worktree is the CARD's playbook, per card |
| Playbook | A markdown file in `<workspace>/.bridge-commander/playbooks/`, one file per playbook, the file name being its id — the repeatable procedure a card is run by, rendered into the worker's Brief at `card.start`. The USER owns them: editing one changes the next card started on it, no restart, no release. The packaged set (this repo's `playbooks/`) seeds a fresh workspace and is the fallback — a workspace file of the same name always wins. Placeholders: `{{CARD_ID}}`, `{{CARD_TITLE}}`, `{{TASK}}`, `{{THREAD}}`, `{{PROJECT}}`, `{{PROJECT_PATH}}`, `{{WORKTREE}}`, `{{BRANCH}}`, `{{WORKSPACE}}`, `{{CLI}}`, `{{REPORT_FILE}}`, `{{ATTR_<NAME>}}`; an unknown one is left as-is, so a typo shows up in the brief instead of vanishing. A playbook MAY open with a frontmatter block — `harness`, `model`, `requires` (attribute names the playbook cannot work without), `branch` (`false` = no branch cut), `keep_worktree` (`true` = neither the worktree nor the worker is ended automatically, for a card reworked in place), `teardown` (a shell command run in the worktree just before the release, to stop what the run started) — all optional, hand-parsed (`key: value`, `key: [a, b, c]`, `true`/`false`) and NOT yaml: anything else in the block is an error naming its line, since a guess there silently starts the wrong worker |
| Lieutenant | Durable orchestrator: `name` (display, emoji welcome), `color`, `avatar` (optional index 0-63 into the sprite sheet; absent = colored-dot fallback), `voice` (optional TTS-engine voice id; absent = the board's voice speaks for it), plus the pair that mints its cards' ids: `prefix` (defaults to the first three letters of the name, editable, and never shared with another lieutenant) and `cardSeq` (its own counter — incremented at creation, never reissued, never rolled back). Its `id` and any derived session name come from the ASCII slug of the name — emoji never reach tmux. It lives in the `lt` **window** of that session — the worker windows it starts cohabit the session with it — and that session is an incarnation, not the entity. What it RUNS ON is `ref.harness` (a property of the session, so a switch is a respawn) plus an optional `model` on the record itself, replayed as `--model` on every spawn and resume. Its charter is NOT board state: it is `lieutenants/<id>/README.md` in the workspace — the standing memory file the agent is launched on, and the only copy. Converses with the captain; proactive inside its mission (creates cards, starts them); never writes to projects |
| Card | Unit of work, owned by one lieutenant. Its `id` is minted by its owner as `<PREFIX>-<n>` (`MON-14`) and is the only name it has — nothing is hung beside it. Cards born before ids were minted keep their hand-written slugs (`pane-interactive`), and no operation tells the two apart. `type`: `plan` 🧠 \| `implementation` 🔥 \| `investigation` 🕵️. `playbook` = the id of the playbook `card.start` renders (a POINTER, never text — a card with none does not start). `body` = the deliverable, always rewritten to current state. `labels` (tags from the board registry). Work attributes live in an open `attributes{}` map, keys by convention: `repo`, `branch`, `worktree`, `session`, `resumeId` (the pair is one address — the CURRENT worker's, rewritten whole at every spawn and resume, and kept as the last worker's when the worker itself is gone so history and forensics survive it), `prs {url, state}`, `artifacts {uri, label}` |
| CardStatus | Live status hung on a card, UI's real-time signal. Worker lease: `absent \| idle \| working \| needs-you`, written ONLY by `card.status` (worker-side), decayed server-side by TTL — and, on the SINGLE-card read only, filled in from the session itself when no lease was ever written (`derived: true`), so a worker that leases nothing still reads alive; plus server-derived `owed` (latest DELIVERED captain message not yet acked — queue truth, not thread order) with `owedState` `queued \| seen` (boundary: the drained cursor), and `unread` |
| Worker | Implementation agent bound 1:1 to a Working card: tmux **window** (`w-<card-id>`) inside its lieutenant's session + isolated worktree. Its standing duties are the `bridge-commander-worker` skill (shipped here, symlinked into the user's skills dir at `workspace.init`); the card's playbook opens by ordering it loaded, and that line is the user's to delete. Ephemeral — dies with the card's Working state, literally: the move out of Working kills the window, and what is left of the worker afterwards is the card's own record of it (`session`, `resumeId`). The session coupling (the lieutenant's SESSION dying takes its worker windows with it — its own `lt` window dying does not) is accepted design |
| Event | Card timeline entry: `text`, `level` (1 = bell, 2 = timeline only), `actor`, `kind` (open token; the board's kinds registry maps kind → emoji + default level) |
| Message | Chat utterance. `target`: a lieutenant's main chat or a card thread. May carry `attachments [{id, name, mime, path}]` (captain uploads); attachments ride the QueueItem to the lieutenant with absolute paths. A card thread is a **context folder**: the interlocutor is always the owning lieutenant, never the worker |
| QueueItem | One durable delivery to a lieutenant. Kinds: captain `message`, `line-passed`, `start-order`, `rework-order`, `card-created` / `card-moved` (captain acts echoed to the owner), `worker-signal`, `worker-said` (a non-owner posted on the card thread), `worker-stopped`, `worker-died`, `worker-stalled`, `worker done`, `pr-merged`, `pr-closed`, `schedule-failed` / `schedule` (a schedule's firing failed, or the same schedule reporting itself healthy again — the kind on the item is what the drain dispatches on, so the recovery must not wear the failure's kind). `seq`-ordered, at-least-once. A `message` may carry `via: "line"` — the channel lives in the ENVELOPE, never appended to the captain's text. (`worker-paused` is an event kind only — pausing is the lieutenant's own act, it never queues) |
| Line | The captain's voice channel: ONE holder at a time, held board-side (`board.line`) because the phone is not the only client. `chat.say` accepts the target `line` meaning "whoever holds it". It follows the last lieutenant to speak in a main chat, or is handed over by `line.pass`; a board that never had a conversation defaults to the founding lieutenant, and only a board with no lieutenant has nobody on the line |
| Archive | Append-only frozen card snapshots with `reason`; `card.restore` resurrects with full state and a loud level-1 event (a snapshot frozen in Working restores to Backlog — only `card.start` may enter Working) |
| Schedule | The board's own clock, and a board object like a card: `name`, the named `hook` it fires, `when` (a cron expression or an interval), `owner` (a lieutenant — where a firing's failure lands), `overlap` (`skip` \| `queue` \| `restart`), `catchup` (`latest` \| `all` \| `none`), `paused`, and its cursor `lastWindow` — the DUE TIME of the last window it handled, never "when it last ran". It fires a HOOK and nothing else. Lives in board state, so a clone of the workspace carries its schedules; host cron did not |
| Label | Board-level tag registry: name + color, palette auto-assigned; cards carry label names |

## Value objects

| Name | Used by | Description |
|---|---|---|
| Charter | the lieutenant's launch prompt | The lieutenant's standing mission prose — NOT a `lieutenant.create` argument and not board state: it is the memory file `lieutenants/<id>/README.md` (see Lieutenant), read at every launch. `--charter-file` on `init`/`lieutenant create` writes it when absent and never replaces it; editing the file is how a charter changes |
| Brief | card.start | The card's Playbook rendered against the card: the task description + acceptance criteria handed to the worker |
| HarnessRef | harness port | Opaque address of a live agent session (tmux target + resume id) |

## Operations

Callers · mechanisms: 🤠 captain (UI click/drag) · ⚓ lieutenant (CLI) · 🛠️ worker (CLI/hook) · ⚙️ server (automatic — no agent turn involved) · 🙋 the user's own agent (CLI, first run only — it is not on the board)

Trust model (v0): the server binds loopback (or a private mesh address) and has no app auth;
actor strings are honor-system. The network boundary is the auth boundary. One operation asks for more
than reachability: `shell.run` stops at the tailnet — through `publicUrl` it takes only a Cloudflare
Access login that config `runEmails` names, signed by the team config `runTeam` names — and also refuses a request that does not come from a
page of the board.

### workspace & lieutenant

| Operation | Signature | Who | When |
|---|---|---|---|
| `workspace.init` | `dir → workspace` | ⚓ (the founding agent) | skill invoked in a fresh dir, **inside tmux** (refuses outside, with instruction); creates `.bridge-commander/`, boots the server, registers the caller as the first lieutenant — the "teleport" |
| `workspace.onboard` | `dir → workspace, lieutenant` | 🙋 (the user's OWN agent, not a lieutenant) | the FIRST run, from a session that is not in tmux: refuses a dir holding a code project (naming what it found) and continues one already holding `.bridge-commander/`; then everything `workspace.init` does, except the founding lieutenant is **Bridget** — chartered from `onboarding/bridget.md`, spawned into her own tmux session, with a welcome message seeded on her thread before the person has said anything, and `board.onboarding` recording the step. Installs nothing; every part is idempotent, so a re-run resumes a half-finished first run |
| `workspace.onboardingStep` | `step → onboarding` | ⚓ (Bridget) | the first-run conversation's memory, on the board so it survives the session having it: `board-up → tools → project → checklist → done` |
| `workspace.open` | `dir → workspace` | ⚓ · 🤠 (CLI) | boot or attach to the board WITHOUT the teleport: bootstraps `.bridge-commander/` in cwd if absent, starts the server when down, prints the URL; no founding lieutenant involved |
| `workspace.addProject` | `url \| path → project` | ⚓ | captain asks to bring a repo into the workspace |
| `workspace.playbooks` | `→ [playbookId]` | ⚓ · 🤠 (the new-card dropdown, and the ✎ picker on a **Backlog** card's playbook chip — a started card rendered its brief already, so its chip shows the pointer and offers no editor) | list the playbooks a card can point at; read off disk on every call |
| `lieutenant.create` | `name, color?, avatar?, voice?, prefix? → lieutenant` | 🤠 lane button · ⚓ on captain's ask | a new mission/domain deserves its own commander; a defaulted `prefix` is nudged aside when taken, an explicit one that clashes is refused; server spawns its tmux session via the harness port, doctrine + the charter read from `lieutenants/<id>/README.md` as launch prompt |
| `lieutenant.patch` | `color?, avatar?, voice?, name?, prefix?, harness?, model?, ref? → lieutenant` | 🤠 (⋯ → settings) · ⚓ (CLI) · ⚙️ (ref re-registration on init idempotency) | cosmetics + voice + the card-id `prefix` (refused when another lieutenant already holds it; already-minted ids never change — a new prefix is about what comes next); `name` changes the display only — `id` and the derived session name stay immutable; `avatar: null` clears back to the colored-dot fallback; `voice: ""`/`null` clears back to the board's voice. `model` is stored on the lieutenant and handed to the harness CLI as `--model` on every spawn AND resume of it, so a respawn keeps it — the board holds no list of model names, the string goes straight through; `null`/`""` clears it back to the harness default (`~/.codex/config.toml` for codex). `harness` MOVES a living lieutenant, which retire cannot (it is refused while cards are owned): the `lt` window is killed (never the session — its worker windows live there), `ref` is rewritten whole as `{harness, session, cwd, window: 'lt'}` with NO `resumeId` (an id one harness minted means nothing to another), and the lieutenant respawns on the same from-nothing path `/reset` and supervision take — doctrine + charter + owned cards + pending queue. Level-1 `harness-switch` event; the conversation is lost, the delivery queue is not. Same harness = no-op, no session touched; a lieutenant with no `ref` is refused (a harness is a property of the session). Applied last in the patch, so a `harness` + `model` call lands on both |
| `lieutenant.retire` | `lieutenant` | 🤠 | explicit only; refused while the lieutenant owns non-archived cards (archive or finish them first); kills its session, removes it, its queue and its chat log, loud level-1 event; the memory file `lieutenants/<id>/README.md` belongs to the role, not the instance — it stays, and the response names its path |

### card

| Operation | Signature | Who | When |
|---|---|---|---|
| `card.create` | `lieutenant, title, type, playbook?, attrs, id? → card` | 🤠 · ⚓ (proactive) | an idea/task is worth tracking; born in Backlog, nowhere else. The owner mints the id from its `prefix` + `cardSeq` (`MON-14`) and the counter advances only when the card is actually born. `id` is API-only: a caller on the wire may pass one, and the CLI refuses it outright — there the owner mints, which is the whole point of the counter. A duplicate id — the mint's included, which a prefix outliving its lieutenant can produce — is REFUSED with a message naming the fix the caller actually has: an explicit free id over the API, a free prefix on the lieutenant from the CLI. No suffix, no retry, no next-free-number: the guarantee is that a collision can never be created silently, not that it can never be attempted |
| `card.start` | `card, {brief?, resume?, harness?, model?, effort?} → worker` | ⚓ (own judgment, or executing a captain drag-order) | ready to work: ONE atomic op — spawn worker window + worktree, bind to card, card → Working. The card's `playbook` is resolved and rendered HERE and only here — title, body, thread and attributes as they stand at this instant, since all four keep changing until then; a card with no playbook is REFUSED, with the available playbooks named (no fallback, no default picked on the card's behalf). Harness/model resolve: explicit arg → the playbook's frontmatter → config default (`harness` only — there is no configured default model, the harness picks its own); a playbook's `requires` is checked BEFORE anything is provisioned, so a card missing an attribute is refused with the attribute named rather than spawning a worker to discover it. The rendered brief is auto-attached as a card artifact (label `brief`, idempotent across resumes); `--resume` reincarnates the recorded worker instead (refuses a brief — steer with `worker.send`; refuses too once the card has been handed off, because the handoff killed that worker and dropped its record — there is nothing left to reincarnate, and a fresh start is the way back. The ONE carve-out is the handoff whose release REFUSED: that record is deliberately kept, and resuming it is deliberately allowed — the worktree it names may hold the only copy of the work, and a resume in place is the way back into it). Every start reads the playbook — there is no second way for a card to begin. Whether a branch is cut is the playbook's call (`branch:` in its frontmatter), falling back to the card type when the block does not say. Implementation cards get branch `bc/<card-id>` — `bc/MON-14`, the id and nothing else, deliberately: the captain reads branch names and wants them aligned with the card, and the PR carries a title for anyone who wants prose. Investigations get NO branch — their deliverable is the report. A card with NO worker record that still carries a `worktree` attribute — the pointer a handoff leaves when its release never landed, and what `card.restore` brings back for a card archived after a refused release — has its start release against that pointer on the same terms: 409 when the checkout still holds work, and the pointer cleared when the ground goes. A pointer is not ownership, though — a pooled lease named by a stale snapshot may already belong to another card's LIVE worker, and the start refuses (409, naming that card) rather than releasing ground out from under it. Without it the reprovision dead-ends on a path that already exists with nothing left to release against. A restart over a finished, dead worker releases that worker's worktree first, running the PREVIOUS run's `teardown` (60s, awaited) in it immediately before — the restart is the moment that checkout is actually destroyed, and it is the one release point a `keep_worktree` playbook ever reaches; a release that refuses still 409s the start. The old record is dropped on the same VERIFIED terms as the handoff's: a pane that cannot be shown to be gone (the kill throws, or its harness is unreachable) 409s the start naming the session to end by hand, rather than spawning a second worker over a live one nothing points at. `plan` cards never start |
| `card.move` | `card, column` | 🤠 drag = **order** · ⚓ only → Your review (the handoff) · ⚙️ only on objective facts (start, merge) | see side effects for drag semantics. A move OUT of Working ends the work, so it ends the worker: the window is KILLED and its record dropped, and the worktree released. The lieutenant has read the diff by then, and a card sitting in review otherwise pinned an idle agent process and a full checkout until someone archived it. Rework after a handoff is a fresh start, by the rule above. Neither the kill nor the release happens for a playbook with `keep_worktree: true` (a card reworked in place) or a worker that never reported done (that checkout and that conversation may be the only copy); a worktree still holding work is kept on its own account, the kill goes ahead regardless |
| `card.patch` | `card, {title?, body?, type?, playbook?, attrs?, labels?, owner?}` | ⚓ · ⚙️ (mechanical attrs: prs, session) | body rewritten to current state before every handoff. `owner` is patchable ONLY while no worker record is bound (see invariant 4) |
| `card.park` | `card → ()` | ⚓ | the narrow lieutenant door out of Working back to Backlog — legal only when the card's worker is absent or dead (liveness re-checked server-side). NOT a release: parking shelves a card to be resumed in the same worktree, so the checkout survives (unlike `card.move`) |
| `card.status` | `card, worker-state` | 🛠️ writes · ⚙️ TTL-decays | the live lease behind CardStatus; single-writer |
| `card.artifact.add` | `card, uri, label? → ()` | ⚓ · 🤠 (📌 on a chat attachment) | promote a file to card artifact — a DELIBERATE act; a chat upload alone never lands here. Idempotent by uri |
| `card.artifact.remove` | `card, uri → ()` | ⚓ · 🤠 | unlist an artifact (the file itself is untouched) |
| `card.artifact.write` | `uri, content, version → version` | 🤠 (the board's file editor) | write a text artifact back to disk. Only a uri ALREADY listed on some card, or one of the workspace-owned files the same screen edits — a workspace playbook, a lieutenant's charter, a hook (see `hook.edit`) — whose path the SERVER builds and compares for equality rather than taking from the client. Only `file://`, never through a `..` or a symlink; anything else is refused, and there is no flag that widens it. `version` is the sha256 the read handed out; if disk moved since, nothing is written and the answer carries what is there now (409), so a lost edit is never silent. Atomic (temp file + rename). **A board-owned file that is not written yet reads as the empty document at version `""`, whatever kind it is** — a charter, a hook — and `""` is exactly what the write reads as "I expect no file", so the first save creates it (and a file that turned up meanwhile is still a 409). A card artifact is not board-owned: its path came from the card, so a missing one is genuinely unreadable |
| `card.archive` | `card, reason` | ⚙️ on merge · ⚓/🤠 otherwise | work landed, died, or was dismissed |
| `card.restore` | `card` | ⚓ · ⚙️ (live evidence for an archived card) | a kill was a mistake; full frozen state + loud level-1 event; Working snapshots land in Backlog |
| `card.get` | `card → card` | 🤠 (opening a card) · ⚓ (CLI `card show`) | the card whole. The board payload (`GET /api/board`) carries only the newest 200 board events and the newest 30 per card, with `eventsOmitted` counting the rest and `notifUnreadOmitted` the unread level-1 events among them; storage keeps every event, and an opened card fetches its full timeline here |
| `board.watch` | `() → stream of board-changed {rev, boot}` | 🤠 | a change is announced, never pushed: the notice names the rev it announces (and the server instance), the tab fetches `GET /api/board` gzipped, skips a rev it already holds, and coalesces a burst into the fetch in flight plus one after it (~300 ms apart) |
| `card.list_archived` | `limit?, offset? → [record], total` | 🤠 (the 🧊 archived mode) · ⚓ (CLI `archive`) | browse the frozen snapshots newest-first — a paginated window over the append-only archive log, never mixed into the live board |

### conversation & delivery

| Operation | Signature | Who | When |
|---|---|---|---|
| `chat.say` | `target: lieutenant-main \| card \| line, text, attachments?` | 🤠 ↔ ⚓ | any time; captain-side is write-ahead: queue first, then `harness.send` wake. Author defaults to the CALLER's identity (session-resolved), never inferred from the target. Captain-side `line` resolves to the holder's main chat and stamps the QueueItem `via: "line"` |
| `chat.page` | `target: lieutenant-main, before?, limit? → [Message]` | 🤠 (scrolling up) · ⚓ (CLI `thread`) | a main chat is an append-only log of its own (`chat/<lieutenant>.jsonl`) and the board payload carries only its newest slice, so older history is paged backwards from the oldest message on screen — oldest-first, EMPTY past the beginning (running out of conversation is not an error). A card thread has nothing to page: it rides the board and dies with its card |
| `line.who` | `() → lieutenant, source: held \| default \| none` | ⚓ · 🤠 | before answering: which voice the captain expects. Never answered from local state |
| `line.pass` | `lieutenant, note → ()` | ⚓ (on the captain's ask) | the work is someone else's territory: moves the line AND queues a `line-passed` delivery carrying the note, so the receiver is woken and greets him in one line |
| `feed.drain` | `lieutenant → QueueItem[]` | ⚓ | first act of every lieutenant turn; the caller self-identifies by its tmux session and drains ONLY its own queue |
| `feed.ack` | `seq` | ⚓ | after handling; only ack removes — unacked re-offers. Identity-scoped: a lieutenant can only commit seqs in its own queue |
| `event.append` | `card \| board, text, kind, level, wakeOwner?, key?, source?` | ⚓ · 🛠️ | agent-authored timeline entry (card) or board-level notice. `wakeOwner` also queues a `card-event` item to the owner — the door an outside process (a workflow, a cron, a hook) wakes a lieutenant through. `key` makes it at-most-once for THAT card: a repeat of that key writes nothing and wakes nobody, answers 200 saying `duplicate` (a poller reporting the same fact is not in error), and keys are kept 7 days — so a five-minute hook watching one red check wakes its lieutenant ONCE instead of sixty times. `source` names the caller on BOTH the timeline entry and the queue item, so a drain at 2am says who woke you. An unkeyed entry identical to the card's latest (same text, kind, level, actor, source) REPLACES it instead of appending — fresh seq and ts, carrying `repeats` and `firstTs` — so a cron's heartbeat stays one line on the timeline; the wake and the bell behave as for any new entry |
| `shell.run` | `command → {ok, code, signal, timedOut, output, truncated, ms}` | 🤠 **only** (▶ on a shell snippet in an agent's chat message, then the confirm dialog showing the exact command) | a lieutenant handed the captain a one-liner its own guard will not run (`gh pr merge …`). `bash -lc` as the board's user in the workspace directory, no stdin; a 120s timeout kills the whole process group; the answer is the tail of stdout+stderr and the exit code, when the command ends — a non-zero exit is a result, not an error. Never automatic: no agent, hook or schedule has this door, and it is the one write that checks the caller. **Tailnet, or a named login**: the connection must come from loopback or a Tailscale address, and a request forwarded from the public address (`publicUrl`; Cloudflare's `Cf-*` headers give it away, since the tunnel's connector is itself on loopback) must carry a `Cf-Access-Jwt-Assertion` that verifies — `iss` exactly `https://<runTeam>.cloudflareaccess.com` (config `runTeam`; unset = nobody), RS256 against that team's keys (`https://<runTeam>.cloudflareaccess.com/cdn-cgi/access/certs`, cached), `exp` in the future, `email` in config `runEmails` (empty = nobody). Otherwise 403 — and `GET /api/config` answers `run: false` to such a page, which then shows no ▶. And the POST must carry an `Origin` that is the very host it was sent to — through the public address, `publicUrl`'s origin — so a page elsewhere cannot aim at it (CSRF protection, not auth). Offered only on a block the dialog can show whole (≤10 lines, ≤1000 chars, nothing invisible). The result lives in the page that ran it; nothing is written to the board |
| `kinds.register` | `kind → emoji, level` | ⚓ | extend the event vocabulary; built-ins stay |
| `label.manage` | `create \| rename \| recolor \| delete` | 🤠 | curate the board's label registry; rename/delete propagate across every card carrying the label |

### worker plumbing

| Operation | Signature | Who | When |
|---|---|---|---|
| `worker.signal` | `card, text` | 🛠️ | real milestones (branch, tests green, PR open) → level-2 event + QueueItem to the owner |
| `worker.done` | `card, outcome` | 🛠️ | worker finished: event + QueueItem wake the owner; the card stays Working until the lieutenant verifies and hands off. PR URLs in the outcome populate the card's `prs` (the PR watch takes it from there); an investigation's report (`.bridge-commander/reports/<card>.md` by convention) is attached as an artifact. The worktree STAYS: `done` starts the lieutenant's half, and verifying the work means reading the diff in it |
| `worker.pause` | `card → ()` | ⚓ | deliberately kill the worker's session with NO died alarm; the card stays Working, the record + worktree survive for `card.start --resume`; supervision skips a paused worker. Composes with `card.park`. `--expect-exit` is the other deliberate stop — the session is ending BY ITSELF and the caller is inside it (a worker holding on a gate), so NOTHING is killed and `--reason` replaces the resume hint. That stop is recorded on the worker, and `card.start --resume` then REFUSES it (409, quoting the reason): resuming starts a second run over the one still in flight |
| worker stop | — | ⚙️ turn-end | a worker turn-end IS the stop signal: card still Working and no `done` → immediate `worker-stopped` QueueItem to the owner + level-2 event, EVERY such turn-end (a worker re-sent after a stop that ends its turn again with no signal has stopped again, and an owner who heard only the first stop is the silence of CMD-26 — `test/workers.test.js`). A turn-end also resets the stall ladder. After `done`, turn-ends only update counters |
| worker death | — | ⚙️ supervision loop | a worker ref dead without `done` → `worker-died` QueueItem to the owner + level-2 event; the card stays Working, flagged — the owner resumes (`card.start --resume`) or parks it |
| worker stall | — | ⚙️ supervision loop | a worker alive but silent too long (no signal/turn-end) → `worker-stalled` event + QueueItem to the owner, RINGING AGAIN once per `BC_WORKER_STALE_SECS` (default 1800) of continued silence: the first hit is level 2 (the lieutenant's), the second and every later hit level 1 (the captain's), numbered and quoting the worker's last word (whichever is newer of the turn-end hook's `text` and the last signal). Any real activity — signal, turn-end, resume, send-reopen, pause, leaving Working — resets the ladder, so the next stall starts quiet again. Events carry the level explicitly; the kinds map is not consulted |
| `sysload.watch` | `() → stream of samples` | 🤠 | on-demand monitoring (⚙️ → machine load): machine CPU/RAM/disk + per-worker/per-lieutenant process-tree load + container count, over a dedicated stream. A pure, side-effect-free read — samples exist only while someone watches (first subscriber starts the sampler, last disconnect stops it); nothing lands on the board |
| `usage.report` / `usage.index` | `{src, days, by, tz, focus} → {buckets, tree, models, prices, quota, index}` · `() → last run` | 🤠 | where the tokens go (📊). The INDEX (`node server/usage.js index --workspace <ws>`, always a child process) folds the new tails of `~/.claude/projects/**/*.jsonl` and `~/.codex/sessions/**/*.jsonl` into fact rows (source, UTC hour, session, model, cwd, branch → tokens by type) under `<state>/usage/` (self-ignoring); per-file byte offsets make every run after the first read only new lines, and one API response is counted once (key `message.id`+`requestId`, max per field — Claude Code writes a response as several lines with growing usage, and a forked subagent opens with a copy of its parent's last one). The REPORT attributes at read time against the board as it stands: branch `bc/<CARD>` → that card's worker (per line: slots are reused), else a worker's or lieutenant's session id (board refs, harness records, or the session's own first prompt), else the cwd (a worktree folder → its card; elsewhere in a workspace → unclaimed; anywhere else → non-BC by repo). $ is API list price per model, a weight and not quota; `<state>/usage/prices.json` overrides rates. A report older than `BC_USAGE_STALE_MS` (default 5 min) starts a run in the background. The quota trail (`quota.jsonl`) is the 5h/7d used% as the Claude statusline and Codex token events report it, one line per change |
| `push.subscribe` / `push.prefs` / `push.unsubscribe` / `push.test` | `subscription (+old, categories) → devices, categories` · `endpoint, categories → categories` · `endpoint → removed` · `() → per-device status` | 🤠 | Web Push to the captain's devices (⚙️ → 📲). Every saved board event and every chat message is classified by the in-tab classifier (`ui/js/notifypolicy.js` `categorize`: done · chat · error · other; never the captain's own) and goes to each subscription whose categories take it (defaults: all but `other`; kept across re-subscribe and rotation), VAPID-signed and aes128gcm-encrypted in-repo. A push service answering 404/410 prunes that device. Starts at the seq the server booted with: a restart replays nothing. Keys + subscriptions in `<state>/push/` (self-ignoring); the worker is `/sw.js` (root scope); a tap opens `/?card=<id>` |

### hook

| Operation | Signature | Who | When |
|---|---|---|---|
| `hook.list` | `() → [{name, event, file, last, running}]` | 🤠 (the config screen's hooks tab) · ⚓ | what this workspace can run and how each one last ended. Read off disk every call, never cached — a hook dropped in a second ago is in the next answer |
| `hook.run` | `name, card?, trigger? → run` | ⚓/🛠️ (CLI) · 🤠 (the tab's ▶) · ⚙️ (a schedule) | run a NAMED hook. ONE code path for all three callers, and the trace line differs only by `trigger`. Deliberately not an HTTP door for outside callers: an external trigger runs on this machine and speaks CLI. `card` fills the card env; a second run of a name already in flight is REFUSED (409) naming the one going; a name that is not an executable file in `hooks/` is a 404 naming the directory. A hook's own outcome — non-zero exit, timeout — is a RESULT, never an error: it lands on the trace and the caller lives |
| `hook.runs` | `hook?, limit? → [run]` | ⚓ · 🤠 | the trace, newest first, read from the TAIL of `hookruns.jsonl` |
| `hook.edit` | — | 🤠 · ⚓ | a hook is a FILE, so editing one is `card.artifact.write` and the file screen: the same 💾, the same version check, the same 409. The gate widens by exactly one shape — an executable file under `.bridge-commander/hooks/`, one level deep or two, no symlink, the path built server-side and compared for equality. A hook nobody has written yet reads as the empty document at version `""` (see `card.artifact.write`), so `bc-axi artifact read` then `write --version ""` is how a lieutenant writes one with nothing but the CLI. A hook created there is born executable, and `hooks/` itself is created on the first write (a fixed name the board owns, like a lieutenant's memory folder) so a workspace with no hooks yet is not the one place a lieutenant cannot write the first one. An EVENT directory is never created: a directory invented from a typo is a hook that silently never fires, so a write into a missing one is refused with the event named and the ones the board fires listed — a legal path whose tree is missing gets that answer, not "unknown artifact" |

### schedule

| Operation | Signature | Who | When |
|---|---|---|---|
| `schedule.add` | `name, hook, when, owner, overlap?, catchup? → schedule` | ⚓ · 🤠 | something should happen on its own — "poll the PRs every five minutes", "sweep at 03:00". The refusals ARE the operation: a `when` that does not parse is refused NAMING the offending text, a `hook` that is not an executable file in `hooks/` is refused (a schedule pointing at nothing is a window that fires nothing, every window, forever), and an owner who is not a registered lieutenant is refused (a failure would land nowhere) |
| `schedule.list` | `() → [schedule + next, last]` | ⚓ · 🤠 | what this board does on its own, when each fires next, and how each last went. A schedule you cannot see is one you will not trust |
| `schedule.show` | `name → schedule + next, last, [run]` | ⚓ · 🤠 | the same for one, plus its recent firings — read from `hookruns.jsonl`, never a second copy |
| `schedule.pause` / `schedule.resume` | `name → ()` | ⚓ · 🤠 | stop one clock without forgetting it. Resume re-arms the cursor at NOW: a pause is not a queue, and a schedule paused over a weekend must not wake up owing sixty windows |
| `schedule.remove` | `name → ()` | ⚓ · 🤠 | forget the schedule. The hook it fired is untouched — they are different objects |

### harness port (internal seam — the multi-harness contract)

| Verb | Signature | Called by | Purpose |
|---|---|---|---|
| `harness.spawn` | `cwd, prompt, opts → HarnessRef` | ⚙️ | birth an agent in a named WINDOW of a session (`opts`: session name, window name — non-numeric: `lt` for the lieutenant, `w-<card-id>` for its workers, which share that session —, state dir, turn-end callback URL, hook install mode); no window name = the agent owns the whole session |
| `harness.send` | `ref, text` | ⚙️ | type into a session (the wake half of delivery) |
| `harness.alive` | `ref → bool` | ⚙️ | liveness check for supervision. `false` means the session is provably GONE, never "I could not look" — a harness that cannot read its own backend THROWS, like any other verb it cannot honor. The board drops worker records on this answer, so a backend hiccup passing for absence would strand a live session nothing points at |
| `harness.resumable` | `ref → bool` | ⚙️ | introspection: would `resume` restore memory? The server picks resume vs relaunch-with-charter on it |
| `harness.resume` | `ref, opts → HarnessRef` | ⚙️ | reincarnate a dead session with memory when possible |
| `harness.kill` | `ref` | ⚙️ | end a session for good (idempotent): the handoff out of Working, the boot sweep, merged-PR cleanup, card archive, lieutenant.retire |
| `harness.onTurnEnd` | `ref, hook` | embedders | turn-boundary detection for port consumers; the SERVER's channel is the spawn-time callback URL — a Stop hook in the session POSTs each turn end (with its tmux session for exact attribution) |

The server speaks ONLY this port. Builtins: `claude`, `codex` (OpenAI Codex CLI) and a
file-backed `fake` for tests; adding a harness is implementing these seven verbs, nothing
else. A verb a harness cannot honor THROWS with the reason — never silently succeeds.
Harness working state (session ids, prompts, turn-end logs) lives in the workspace's
`.bridge-commander/harness/` — never global; spawned session names are unique per workspace.

**Optional capability verbs.** Beyond the seven REQUIRED verbs a harness MAY expose extra
verbs for features not every harness can honor. The port never validates them (requiring
one would force every harness, `fake` included, to implement it); the server
capability-checks at the call site (`typeof impl.openPane === 'function'`) and degrades
gracefully when the verb is absent. Current optional verbs (pane viewing, slash commands,
session status, window adoption):

| Verb | Signature | Called by | Purpose |
|---|---|---|---|
| `harness.openPane` | `ref, {onFrame, intervalMs?, lines?, burstMs?, burstWindowMs?} → {close()}` | ⚙️ pane hub | stream the pane's rendered screen as change-detected frames (`intervalMs` defaults to ~1000, `lines` — scrollback depth — to ~200; `burstMs`/`burstWindowMs` are the paneInput burst, see `harness/README.md`) (strings, MAY carry ANSI SGR) — served to the captain over a dedicated per-target SSE (`GET /api/cards/:id/pane/stream`, `GET /api/lieutenants/:id/pane/stream`), ref-counted so N viewers share ONE feed and the last disconnect releases it; harness lacks the verb → `unsupported`, nothing to watch → `no-pane`, concurrent-pane cap → `busy` (all clean SSE events, never an HTTP error) |
| `harness.paneSnapshot` | `ref, {lines?} → string` | ⚙️ pane hub | one-shot capture for the stream's initial paint |
| `harness.paneInput` | `ref, {text?\|key?} → void` | ⌨️ pane input | forward RAW input to the pane — `text` typed literally (multi-line rides a bracketed paste), `key` one tmux key name (`Enter`, `BSpace`, `Up`, `BTab`, `C-c`, …); served over `POST /api/cards/:id/pane/input` and `POST /api/lieutenants/:id/pane/input` (same ref resolution as the streams: 404 nothing to type into, 501 harness lacks the verb, 502 the harness refused). Deliberately **not** `send` — no type→settle→Enter and no composer verification, which are right for a brief and wrong for an arrow key. Payload rules (key XOR text, the key grammar, the byte-counted text cap) come from the SHARED `validatePaneInput()` in `port.js`, so no harness can be laxer than another. Also bursts the open pane feed to ~120ms for ~1.5s so the echo does not sit behind the 1s poll |
| `harness.commands` | `ref? → [{name, description, args?}]` | ⚙️ | list the slash commands this session honors (drives the UI's command palette). `ref`, when given, SCOPES the answer to that session — claude's `/output-style` offers the styles installed in the session's own cwd on top of the user-level ones. `args` is OPTIONAL metadata (`[{value, description}]`): the values the command accepts as its SINGLE argument, so the composer can keep completing AFTER the command name (`ui/js/slash.js`); a harness that omits it behaves exactly as before — the picker closes on the space. Everything typed after the command name is ONE argument: a value may contain spaces and is never tokenized |
| `harness.runCommand` | `ref, line → string` | ⚙️ | run one slash-command line in the session (pass-through or emulated per harness) and return the reply text. Unknown names throw — and so does a command whose argument is missing or unrecognised, BEFORE it does anything: claude's `/output-style` writes the style into the session's own `.claude/settings.local.json`, so a typo must not sit there waiting to surprise the next conversation. The setting is read at process start, so the reply says it applies the next time that session STARTS, naming no command to get there (`/reset` exists only for lieutenant targets) — no harness verb restarts a session on the caller's behalf |
| `harness.status` | `ref → {model, contextUsed, contextWindow, rateLimits?}` | ⚙️ | session vitals; the server caches the result at each turn-end and serves it on the board payload (the lane/card context bars) |
| `harness.adoptWindow` | `ref, window, taken? → HarnessRef\|null` | ⚙️ supervision | migrate a session-granular ref to window granularity without restarting the agent — the tmux adapters rename the session's first window (the lieutenants registered before their ref carried a window) — `taken` names windows that belong to someone else and must never be adopted; `null` = the agent's window cannot be identified, keep the old ref |

## Invariants

1. **Board is truth.** No shadow files, no mirror: cards + queues in `.bridge-commander/` ARE the state. Agent conversation memory is a cache; restart of any session is a non-event. Unbounded logs are append-only files beside the board and are the truth for what they hold — the archive, the delivery queues, and a lieutenant's main chat — never copied back into `board.json`, which would be two truths and a rewrite of everything on every write.
2. **Lieutenants never write to projects.** Every change reaches a project through a worker in an isolated worktree, shipped the way the card's playbook says.
3. **Working ⇔ unfinished task, which SHOULD have a live worker.** The way into Working is `card.start`, spawning the worker atomically (or `worker.send` reopening a done-but-alive worker, which is legal only while the card has not left Working — the move out kills it — EXCEPT on a `keep_worktree: true` card, whose worker survives the handoff by design and is sent to in `Your review` to rework the card in place). A Working card may lose its worker only by accident (process died, machine rebooted) — the server flags it and queues the owner; a wound to heal — or by `worker.pause`, the ONE deliberate stop, marked so supervision never reads it as a wound.
4. **One owner while work is bound.** Every card belongs to exactly one lieutenant. Reassignment is legal ONLY for a card with no worker record; mid-work handovers stay forbidden (archive + recreate). The captain converses only with lieutenants (card threads included). `tmux attach` on a predictable session name (`bc-*`; the founding lieutenant keeps its own session name) is the escape hatch, not a channel.
5. **Territory.** Peer review is the captain's shelf: nothing but a merge-archive touches it.
6. **No merge without the captain's word.** A standing per-project authorization (yolo) IS the captain's word; absent it, PRs wait.
7. **Write-ahead delivery.** Queue write precedes the send-keys wake; at-least-once; only ack removes. A dead session loses nothing.
8. **Supervision is infrastructure.** The server watches sessions, turn-ends, and PRs; lieutenants are purely reactive to their queue — no agent-armed watcher, no poll, no turn ending blind.
9. **Delegation over subagents.** Work that deserves representation gets a card + worker, not an invisible subagent.

## Side effects

| Trigger | Effect |
|---|---|
| captain drags any column → Working | start-order QueueItem to the owning lieutenant → it briefs and runs `card.start`; the card does not move until then (it carries a visible `pendingOrder` marker, cleared by any applied move) |
| captain drags Your review → Backlog | rework-order QueueItem carrying the captain's thread comment; same `pendingOrder` marker |
| captain creates / moves a card | `card-created` / `card-moved` QueueItem to the owner (awareness, not an order) |
| `card.start` | worker spawned (worktree + window), card → Working, level-2 event, brief auto-attached as an artifact |
| `card.start` on a base it could not refresh | `stale-base` level-1 event on the card, naming what failed — the start still proceeds on the last-known tip. A worktree that cannot be put ON the fetched tip is the other half: the start is REFUSED (502) naming the sha it got and the sha it wanted, since a worker on an unknown base is worse than no worker |
| `chat.say` by captain | QueueItem (write-ahead, attachments riding along) + `harness.send` wake to the owning lieutenant |
| `chat.say` starting with `/` | routed to `harness.runCommand`, reply lands in-thread — NO QueueItem, no wake, no owed. On a card target the command addresses the WORKER session (unlike say, which always talks to the owner). The board's own `/reset` respawns a lieutenant outright, and is marked for the duration of the call so supervision reads neither the gap as a crash nor races the restart with a respawn of its own |
| `chat.say` on a card thread by anyone but the owning lieutenant (its worker, a peer, unidentified tooling) | `worker-said` QueueItem waking the owner — the thread alone notifies nobody |
| `worker.send` by the lieutenant | text typed into the card's live worker session (harness `send`, verified submission) + level-2 event; on a done-but-alive worker it REOPENS the turn (record reset, card → Working) — send = "more work for this worker" — which the handoff closes for good: it killed the worker and dropped its record, so a send after it is the loud no-worker error, pointing at a fresh start. The exception is the handoff's own: a `keep_worktree: true` card keeps worker and checkout through the move, so a send in `Your review` still reopens that same conversation — the rework-in-place flow the key exists for. `card.start --resume` refuses a brief and points here |
| worker signal | level-2 event on card + QueueItem to the owning lieutenant |
| worker turn-end without `done` (card still Working) | `worker-stopped` QueueItem to the owner + level-2 event, immediately — a stopped worker is never invisible |
| worker alive but silent past the stall window | `worker-stalled` event + QueueItem to the owner, re-fired every window while the silence lasts — level 2 first, level 1 from the second hit on (see *worker stall* above) |
| worker done + lieutenant review | lieutenant rewrites body, moves → Your review — the level-1 handoff |
| PR merged (server watch) | card archived (`merged`), worktree released (the archive rules below — usually already released at the handoff; a refusal rides the archive note as well as the timeline), lingering worker session killed, level-1 event, `pr-merged` QueueItem to the owner |
| PR closed unmerged (server watch) | `pr-closed` QueueItem to the owner — a decision, not an archive |
| card leaves Working (`card.move`) | the worker DIES — its window is killed and its registry record dropped — and its worktree is released; the handoff is the end of the work (`keep_worktree: true` and a worker that never reported done are the exceptions to BOTH; a worktree still holding work is kept on its own account, and the kill goes ahead anyway). The card keeps `session` and `resumeId` so the run stays readable afterwards. The kill is VERIFIED — the record is dropped only once the pane is provably gone; a pane that survives it keeps its record and lands a level-1 event on the card, never a silent leak. That bell rings ONCE per record, not once per attempt, and a kill that later succeeds makes the next failure news again. A release that refused, or that could not run at all, keeps the record too (the window is dead either way — only a release that positively landed drops it, and a worker that had no worktree to begin with has nothing to hold): that entry is the last handle on the work still standing on that checkout, archive is where it gets its next turn, and `card.start --resume` still works against it on purpose — the only copy of the work may be in there. A playbook's `teardown` runs in the worktree immediately before the release, best effort, 5 min; a level-2 event names the path, and names the reason when the release is refused. A released worktree drops the card's `worktree` attribute — no reader is left pointed at a directory that is gone |
| card archived (any reason) | any worker session still bound to the card is killed — verified the same way, and the record dropped only once the pane is gone (an archived card has neither Working nor worker); usually there is none left, the handoff having killed it already; the worktree is released after the `card-archived` hooks — always, `keep_worktree` included, since nothing is left to rework. Already released at the handoff = a no-op, and the playbook's `teardown` does not run again either — it had its turn there. A handoff release that was REFUSED leaves the checkout standing, and that is the case where this release point gets a second attempt at a `teardown` that failed |
| rework restart (`card.start` over a finished, dead worker) | the previous worker's worktree is released before the new one is cut, and the PREVIOUS run's recorded `teardown` runs in it first (60s, awaited) — the restart is the moment that checkout is actually destroyed, so it is where a `keep_worktree` playbook's container is finally stopped. The teardown's outcome never steers the release: a refusal still 409s the start, exactly as it did before |
| worker session dies without `done` | `worker-died` QueueItem to the owner + level-2 event; card stays Working, flagged |
| server boot | one sweep of the worker registry: every record whose card is off the board, or on it but not in Working, has its window killed and its record dropped (the handoff's exceptions — `keep_worktree: true`, and a worker that never reported done — apply to a card still on the board and spare it entirely, plus one of the sweep's own that spares the RECORD only: a record whose worktree is still UNRELEASED has its window killed like any other, but the entry survives, because it is the last handle on the work standing there, which is exactly what `card.park` and a refused release each leave behind. A record with no worktree holds nothing and goes. Off the board there are no exceptions: no card will ever come back for it). A record the board has already failed to end, whose card is no longer on the board, is the sweep's one terminal path: it is dropped anyway on the next failure, with a level-2 event naming the session left running — keeping a record protects work somebody may come back for, and nobody is coming back for an archived card. A record whose card is still on the board is kept, and keeps refusing `card.start`. A worker outlives neither its card's Working state nor a restart of the board that forgot to notice |
| lieutenant session dies | server auto-respawn (resume when possible; else relaunch with charter + owned cards + pending queue as the prompt — plus the paths of any `handoff*` artifacts on its plan cards, as "read these first" pointers), level-1 event, drain nudge; 3 failed attempts → level-1 needs-captain |
| level-1 event / owed reply | captain's bell: unseen = level-1 events ∪ unseen lieutenant thread replies, per user, cleared by reading — bridge semantics |
| `worker.done` · worker death · card archived | lifecycle hooks: the workspace's own executable scripts in `.bridge-commander/hooks/<event>/` run (see below) |
| a schedule's window comes due | `hook.run` on its hook, `trigger: schedule:<name>` — one trace line like any other run. A firing that FAILS lands a level-1 board event and a `schedule-failed` QueueItem on the schedule's OWNER, carrying the hook's output, once per distinct failure (see the clock, below); a firing that succeeds says so on the trace and nowhere else (a clock that narrated every success would be noise). Never the captain — owners are lieutenants |
| a schedule's hook or owner goes missing | the schedule carries a `problem` and says so in `list`/`show`, and its owner is woken ONCE — never a silent dead window, and never one wake per window |

### Hooks

A hook is an executable file the workspace owns, spawned directly with `BC_*` in its env,
cwd = the workspace root. The namespace says which kind it is, and that is the whole rule:

| path | kind | what fires it |
| --- | --- | --- |
| `.bridge-commander/hooks/<event>/<name>` | **lifecycle** | that lifecycle event |
| `.bridge-commander/hooks/<name>` | **named** | nothing — a caller does, through `hook.run` |

**Directory means event, file means name**, so the two share one directory and never collide.
Missing dir = no-op; non-executables and dotfiles are skipped.

There is no hook API and there must not be one: a hook is bash with `bc-axi` on its `PATH`
(the runner APPENDS the CLI's directory — the guarantee is *reachable*, not *mine*, so a
`bc-axi` the operator put earlier on `PATH` still wins), so the board's whole vocabulary is
already reachable from a shell script — including `bc-axi event <card> --wake-owner`, which is how a hook wakes a lieutenant.
It is the same door every other caller uses; there is no second one.

**Lifecycle hooks** run on their event — alphabetical, sequential, context via env
(`BC_EVENT`, `BC_CARD`, `BC_REPO`, `BC_WORKTREE`, `BC_BRANCH`; empty when N/A). Events v1:
`worker-done`, `worker-died`, `card-archived`.

**Named hooks** run through `hook.run` and only through it. `BC_EVENT` carries the hook's own
name; `BC_CARD` / `BC_WORKTREE` / `BC_BRANCH` are empty unless the caller supplied a card.
**One run per hook name at a time**, board-wide: a second `hook.run` while the first is in
flight is refused, naming what is already running, so a five-minute poll and an impatient ▶ do
not overlap. A name that is not an executable file in `hooks/` is an error naming the
directory, never a silent success.

### The clock — schedules

Nothing in a workspace should have to say *"do that at eight tomorrow"* through host cron:
invisible to the board, gone when the machine is reimaged, living outside the repo that carries
everything else. A **schedule** is a board object instead — an owner, a life in board state, a
visible last fire and next fire — and it **fires a hook, and nothing else**. That is the whole
simplification named hooks buy: the clock does not need to know about commands, cards or wakes,
because the hook is bash and decides for itself. It goes through `hook.run` like every other
caller; the clock gets no private door.

**when** is a cron expression (5 fields, LOCAL time, `*/n`, ranges, lists, `jan`/`mon` names,
and the classic day-of-month OR day-of-week rule) or an interval (`30s`, `5m`, `2h`, `1d`). An
interval's windows are a fixed grid anchored at creation, so deferring one never drifts the
rest. A `when` that does not parse is refused at `schedule.add`, naming the offending text.

**The cursor is `lastWindow`** — the DUE TIME of the last window handled, never "when it last
ran". Windows are a function of that cursor and the clock, which is what makes a restart
neither lose a due window nor fire one twice: the first tick after a boot sees exactly the
windows that came due while nobody was watching.

**catch-up** decides what happens to those: `latest` (default) fires ONCE — the answer to a
laptop that slept over the weekend —, `all` fires each of them in order (capped, and the cap is
reported), `none` fires only what came due while the scheduler was actually watching. Every
policy still advances the cursor past what it dropped.

**overlap** decides what a window does when the previous firing is still running — the
five-minute poll that takes six minutes. `hook.run` already refuses a second run of a hook in
flight; this is the policy over that refusal. `skip` (default) does not run **and records the
skip** in the trace, because a schedule whose every window is skipped must not look like one
that is working. `queue` leaves the cursor where it is, so the window is re-offered when the
firing in flight finishes — a queue that survives a restart, because it is board state and not
a list in memory. `restart` kills what is running (the whole process group, traced as
`canceled`) and lets the displaced window take the name. A catch-up backlog is NOT an overlap:
it drains one window at a time, in order.

**A firing that fails lands on its owner** — a level-1 board event and a `schedule-failed`
QueueItem carrying the hook's output, never only a log line. Once per DISTINCT failure, through
the same key store `event.append --key` uses: a 5m schedule whose hook is permanently broken
fails 288 times a day, and a drain holding 288 identical items is quieter than one holding a
single item, because its owner stops reading it. The signature is how it went wrong plus the
tail of what it said, so a hook that starts failing differently is heard as new; a repeat still
lands on the timeline at level 2, so the record stays whole. The first green firing after a
failing one says so and forgets the key, which is what makes the next failure new again. So
does a schedule whose hook or owner has gone missing since it was added, once rather than once
per window, with the reason sitting on the schedule where `list` and `show` print it.

The board ships with one hook and one schedule, registered at `workspace.init`: **`gh-watch`**,
every 5 minutes, polling `gh` for the `bc/` branches of live cards and waking the owner when a
check goes red, with the check name and the link. `event.append --key` is what keeps one red
check from being sixty wakes. A clock with nothing on it is a feature nobody tests.

### The trace — `hookruns.jsonl`

Every run of either kind appends one line to `.bridge-commander/hookruns.jsonl`:
`{hook, trigger, card, started, ms, code, ok, timedOut, output}` — append-only, the same shape
as `archive.jsonl` and the delivery queues. It is written by the RUNNER, so lifecycle hooks
land in it too. `trigger` is the lifecycle event for a lifecycle hook and whatever the caller
named itself for a named one (`cli`, `board`, `schedule:<name>`). `hook.runs` reads it from the
TAIL, never whole. Two more flags appear on firings the clock produced: `skipped: true` for a
window an overlap policy refused to run (no exit code — it never ran), and `canceled: true` for
a run `restart` killed mid-flight. Both are firings, and both are visible as such.

Hooks are fire-and-forget — they never block or fail the lifecycle outcome they observe
(per-hook timeout ~120s, `BC_HOOK_TIMEOUT_MS` overrides, then kill; output captured and
capped). The ONE ordering guarantee: `card-archived` hooks finish (or time out) BEFORE the
worktree release, so a hook can still reach paths inside `$BC_WORKTREE` — but only when there
is one left: the handoff (`card.move` out of Working) usually released it already, and a
released worktree is never named again, so `BC_WORKTREE` is empty for those. Each run lands on
the timeline: `hook-ran` level 2 per success, `hook-failed` level 1 (the captain's bell) with
filename + exit detail + trimmed output; an archived card's events land on the board stream
with a card reference, and failures also queue to the owner.

### Playbook teardown

The per-playbook counterpart of a hook: `teardown: <shell command>` in the frontmatter stops
what THAT playbook's run started (a devcontainer, a compose stack) — a container that outlives
its worktree is the same bug as a worktree that outlives its work, one layer down. It runs at
every release — the handoff, archive, and the rework restart — immediately before the worktree
goes, cwd = the worktree, same `BC_*` env (`BC_EVENT=teardown`). `keep_worktree: true` runs
neither it nor the release AT THE HANDOFF, since the container is part of what is being kept —
but the RESTART, the moment that kept checkout is actually destroyed, does run it. A worktree
already released runs neither again, and a run that SUCCEEDED is never repeated for the same
worker; one that failed stays retryable at the next release point.

Every run lands on the timeline — `hook-ran` / `hook-failed`, text = the command, exit detail,
duration and the TAIL of its output — because a teardown that worked has to be as visible as
one that failed. Best effort: a non-zero exit or a timeout (then the whole process group is
killed) lands its event, queues to the owner, and the release goes ahead exactly as if no
teardown had been configured. Nothing is lost by carrying on — a container still holding the
checkout makes the release refuse on its own, and say why.

The budget is **5 min** at the handoff and at archive, where the command is fired un-awaited
and nobody is on the line, and **60s at the restart**, which is awaited inside the `card start`
request ahead of provisioning and a spawn. `BC_TEARDOWN_TIMEOUT_MS` overrides both.

## Memory

| Knowledge | Home |
|---|---|
| Factory doctrine (roles, columns, delegation, etiquette — ~1 page) | the skill |
| Captain preferences | workspace `captain.md` (seedable from a global default) |
| A lieutenant's own charter (its standing mission, hand-editable) | workspace `lieutenants/<id>/README.md` — read into every launch prompt, kept when the lieutenant retires |
| Per-project engineering learnings | workspace memory, proactively maintained by lieutenants |
| Project-intrinsic knowledge | the project's own `AGENTS.md`, written by workers via delivery |
| Card-scoped state | the card: body, thread, events, attributes |

The workspace `AGENTS.md` is the lieutenants' shared memory; its first instruction loads the
skill, and the skill loads `captain.md` + learnings.
