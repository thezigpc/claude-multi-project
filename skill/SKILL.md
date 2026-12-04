---
name: claude-multi
description: How to use the Claude Multi-Project extension installed on this machine - session archive and ledger, handoff to a fresh session, builder job folders, session naming, and seeing or opening other project windows. Use when asked to hand off, archive, look up a past session or decision, create a builder job, or check which projects and sessions are open.
---

# Claude Multi-Project

This machine has the Claude Multi-Project VS Code extension and its hooks. Everything it does for a session goes through plain files and one helper script:

    node "{{CM}}" <command>

The helper finds your session from `CLAUDE_CODE_SESSION_ID`. Run it from the project folder.

## What happens without you doing anything

- Each time you finish a reply, a hook copies this session's transcript to `<project>/.claude-archive/sessions/<date>_<name>_<id>/` (`transcript.jsonl` complete, `transcript.md` readable) and updates the ledger `<project>/.claude-archive/INDEX.md`.
- The archive is kept out of git through `.git/info/exclude`. Never commit it, and never copy it into a deploy or package: transcripts contain everything a session read.
- In projects where the user turned automatic handoff on, the hook asks you to hand off when your context is nearly full. Follow the steps it prints.

## Looking something up from an earlier session

1. Read `<project>/.claude-archive/INDEX.md` to find the session or job.
2. Read that session's `handoff.md` if it has one.
3. Search its `transcript.md` for the detail (Grep). Do not read whole transcripts.

Project memory holds the durable facts; the archive holds the history.

## Handing off to a fresh session

Run `handoff-info` and follow what it prints. In short:

1. Write `handoff.md` in the folder it names, for a reader with none of your context: Goal, Current state, Decisions made (with reasons), Open items and next steps, Jobs in flight, Key files, Gotchas, Memory changes.
2. Update project memory with the durable facts, and list the memory files you changed under "Memory changes".
3. Run `handoff-done`. The extension opens the replacement session in this project's VS Code window; it reads the handoff.
4. Tell the user the new session's name. The old tab stays open until they close it.

If builders or other sessions still owe you a report and the hook asked for the handoff, run `handoff-defer` instead and carry on.

## Builder jobs

When you plan work for a builder session:

1. `job-new <topic>` creates `<project>/.claude-archive/jobs/<date>_<topic>/` and prints the paths.
2. Write the builder's instructions to that folder's `handoff.md`. Tell the builder to work on a branch, not to push or release, and to write `report.md` in the same folder and report back to you.
3. After you have reviewed the work, run `job-status <folder> done` (or another status such as `rejected`).

Use this in place of `HANDOFF-<topic>.local.md` files in the repo root.

## Session names

Sessions are named `<Prefix>-<Model>`, for example `MyProject-Opus`, and a replacement after a handoff is `<Prefix>-<Model>-<date>`. The prefix is the project's label in the extension, by default the folder name. To rename the session you are in, ask the user to type `/rename <name>`.

## Seeing and opening project windows (this machine only)

State lives in `{{HOME}}`:

- `windows/<pid>.json`: one per open VS Code window, rewritten every 3 seconds: `name`, `folders`, `claudeTabs`, `claudeStatus`, `updated` (ms). Ignore files older than 20 seconds.
- `sessions/<session-id>.json`: one per Claude session: `name`, `model`, `cwd`, `contextPct`, `contextTokens`, `handoff.status`, `updated`.
- `config.json`: project list, auto-open list, groups, labels, backup folder, handoff settings. Change it only when the user asks.

To open a project window with Claude in it (Windows): `powershell -File "{{LAUNCHER}}" -Project <folder>`. It also takes `-Group <name>` and `-Status`.

## Limits

- All of this is per machine. A session on another PC has its own archive, state files and windows; reach it with cross-session messages (ListAgents, SendMessage), and it runs its own copy of this helper.
- The extension does not pass prompts between running sessions. Use cross-session messages for that.
- Do not edit `~/.claude/settings.json` hooks or the scripts under `bin`; the extension reinstalls them.
