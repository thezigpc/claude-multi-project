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

A builder is a throwaway session started for one job and closed afterwards. Do not rely on a standing builder session.

1. `job-new <topic>` creates `<project>/.claude-archive/jobs/<date>_<topic>/` and prints the paths. In the commands below, `<folder>` is that folder: its name (`<date>_<topic>`) or its full path.
2. Write the builder's instructions to that folder's `handoff.md`. Use absolute paths in it: the builder usually works in its own git worktree (`<project>/.claude/worktrees/<topic>`, branch `builder/<topic>`, made from the project's current commit), where `.claude-archive` does not exist. Commit anything the builder needs before you start it. Say what to build, how to test, and what is out of scope.
3. `job-start <folder>` asks the extension to start the builder. It runs headless: in the background, with no chat tab, named `<Prefix>-<Model>-<topic>`, with a first prompt that points at the handoff. The user can watch it in a viewer panel. Options: `--model sonnet` (default), `--mode auto` (default; others: `acceptEdits`, `bypassPermissions`, `dontAsk`, `plan`, `manual`), `--no-worktree` to work in the project folder itself.
4. The command waits about a minute and prints one of these:
   - **Builder started**: go to step 5.
   - **Waiting for the user's approval**: a dialog is open in VS Code. Do not send another `job-start`. Tell the user, then go to step 5: `job-wait` also waits for the approval.
   - **Builder NOT started**: the user declined. Do not retry unless the user asks. Tell the user, and offer to do the job yourself or with a subagent (Agent tool).
   - **Builder FAILED**: it ended with an error. Tell the user what was printed. You may try once with `--no-worktree`; do not loop.
5. Run `job-wait <folder>` **as a background command** (Bash with `run_in_background`). The builder cannot message you; this command is how you hear from it. It ends when the builder finishes its turn and prints the builder's final reply, the report path and where the work is. You are re-invoked when it ends, so do not poll. If you are a non-interactive session that cannot be re-invoked, run it in the foreground with a long command timeout; if it times out, running it again is safe.
6. Review the branch and `report.md`. If something needs changing, `job-send <folder> "<message>"` and then `job-wait` again in the background. The builder keeps its context until the job is closed.
7. `job-status <folder> done` (or `rejected`, `cancelled`) records the outcome and closes the builder. Its transcript is in the ledger, and its worktree and branch stay for you to merge. When you no longer need them: `git worktree remove <worktree path>` and `git branch -D builder/<topic>` (both printed by `job-start`). For a job that only reads, `--no-worktree` avoids them.

`builder-status` lists this project's builders with status, cost and whether each report is written.

What a builder can and cannot do:
- Its first prompt tells it to commit its work on its `builder/` branch unless your handoff says not to, and never to push, merge or release. Where the handoff and that prompt differ, the handoff wins.
- Nobody attends it. It cannot ask questions or get an approval mid-job, so write the handoff to be complete: exact goal, how to test, what is out of scope, what to do if blocked.
- In `auto` mode Claude's safety classifier decides each command, and refused commands are reported back to you in its final reply. In `acceptEdits` it can edit files but most shell commands are refused, so it cannot run tests.
- With `--no-worktree` it shares your working folder. It may switch branches there; check `git status` and the current branch before you continue your own work.

Rules:
- You cannot approve a builder yourself. Starting one is the user's decision: a dialog, or an allowance they turned on. Never look for a way around a refusal.
- Ask for `bypassPermissions` only when the job needs it and say why in the handoff; the user sees the mode before approving.
- One builder per job. Start separate jobs for separate pieces of work.
- If `job-wait` says the builder was interrupted (its VS Code window was closed or reloaded), tell the user; `job-send` continues it.

Use job folders in place of `HANDOFF-<topic>.local.md` files in the repo root.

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
- The extension does not pass prompts between running chat sessions. Use cross-session messages for that. Builders are the exception: use `job-send`.
- Do not edit `~/.claude/settings.json` hooks or the scripts under `bin`; the extension reinstalls them.
