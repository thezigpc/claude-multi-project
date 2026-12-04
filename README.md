# Claude Multi-Project

A local VS Code extension, a set of Claude Code hooks and a PowerShell launcher for working on many projects with Claude Code.

## What it does

- **Opens Claude automatically.** In projects on the auto-open list, the extension opens a Claude Code editor tab a few seconds after the window starts, if one isn't already open. It retries up to 4 times and tells you if it still fails.
- **Archives every session.** Each time a Claude session finishes a reply, its full transcript is copied into the project's `.claude-archive` folder, with a readable Markdown version and a ledger index. This costs no tokens.
- **Hands off full sessions.** In projects where you turn it on, a planner session whose context is 70% full writes a handoff, updates memory and starts a fresh replacement session. `/handoff` does the same on demand in any session.
- **Sessions view with rename.** Lists the current project's sessions with model, context level and last activity. Rename any of them.
- **Projects sidebar, groups and dashboard.** Open or switch to any project window, open saved groups of projects, and see every window and session at a glance.
- **Backup folder.** Each project's archive and memory are copied to one folder (default `C:\ClaudeArchives`) for your own backup job.

## Requirements

- Windows, VS Code 1.90 or later, and the Claude Code extension.
- Node.js on the PATH. Claude Code runs the hooks with `node`.

## Install on a machine

1. Download `claude-multi.vsix` from the latest release of this repository.
2. Install it:

   ```powershell
   code --install-extension .\claude-multi.vsix --force
   ```

3. Open or reload a VS Code window. The extension offers **Install Hooks**; accept it. You can also run **Claude Multi: Install / Repair Claude Hooks** at any time.
4. Open `%USERPROFILE%\.claude-multi\config.json` (gear icon on the sidebar) and set `projectRoots` to where your projects live.

Step 3 copies the scripts to `%USERPROFILE%\.claude-multi\bin`, adds three hooks to `%USERPROFILE%\.claude\settings.json` (a backup is saved beside it), sets Claude to keep its transcripts for 10 years if you have not set a period, and writes the `/handoff` command and a `claude-multi` skill so Claude sessions on that machine know how to use all this.

Each machine keeps its own state, archive and backup folder. Sessions on different machines reach each other with Claude Code's own cross-session messages.

## Install by asking Claude

On a machine that has Claude Code, paste this to a fresh session:

```text
Install the Claude Multi-Project extension on this machine from
https://github.com/thezigpc/claude-multi-project and learn how to use it.

1. Check that the `code` command (VS Code) and `node` (Node.js) both work in a
   terminal. If either is missing, stop and tell me.
2. Download the latest release to a temporary folder:
   https://github.com/thezigpc/claude-multi-project/releases/latest/download/claude-multi.vsix
3. Install it: code --install-extension <path to claude-multi.vsix> --force
4. Find the installed extension folder, named claude-multi.claude-multi-<version>,
   under the .vscode/extensions folder in my home folder, and run:
   node "<that folder>/core/install.js"
   It adds three hooks to my Claude settings.json (saving a backup first), a
   /handoff command and a claude-multi skill.
5. Ask me which folders hold my projects. Then set "projectRoots" to those folders
   in the file .claude-multi/config.json in my home folder. Create the file if it
   does not exist; a file with only "projectRoots" is valid.
6. Read .claude/skills/claude-multi/SKILL.md in my home folder so you know how to
   use the extension, and the repository's README.md for the rest.
7. Tell me exactly what you installed and changed, and remind me to reload any
   open VS Code windows.

Change nothing else in my Claude settings.
```

## Updates

Once a day the extension checks this repository for a newer release. If there is one, the VS Code window you are using offers **Update**, **Release Notes** or **Skip This Version**. Updating downloads the release's `claude-multi.vsix` from GitHub and installs it; reload each window afterwards. The hooks, the `/handoff` command and the skill are refreshed from the new version when a window starts.

Run **Claude Multi: Check for Updates** to check now. Turn the daily check off with the `claudeMulti.checkForUpdates` setting.

To publish an update: raise `version` in `package.json`, build the VSIX, and create a GitHub release tagged `v<version>` with `claude-multi.vsix` attached.

## Build from source

```powershell
git clone <this repository>
cd claude-multi-project
npx --yes @vscode/vsce package --skip-license --allow-missing-repository -o claude-multi.vsix
code --install-extension .\claude-multi.vsix --force
node core\install.js
```

Then run **Developer: Reload Window** in windows that are already open.

## Everyday use

| To do this | Do this |
|---|---|
| Turn auto-open on or off | Right-click the project and choose **Auto-Open Claude: Turn On/Off**, or click `Auto-Claude` in the status bar |
| Turn automatic handoff on or off | Right-click the project and choose **Automatic Handoff: Turn On/Off** |
| Hand off a session now | Type `/handoff` in that session |
| Set a project's session name prefix | Right-click the project and choose **Set Session Name Prefix...** |
| Rename a session | Click the pencil on it in **Sessions in This Project** |
| Read an old session | Click the book icon on it, or open the ledger from the Sessions title bar |
| Resume an old session | Right-click it and choose **Open Session in a Claude Tab** |
| Change the backup folder | Run **Claude Multi: Choose Backup Folder...**, or change it in Settings under "Claude Multi" |
| Open a group | Click ▶ on the group, or run **Claude Multi: Open Group** |
| See everything | Run **Claude Multi: Show Status Dashboard** |

## The archive

```
<project>\.claude-archive\
  INDEX.md                              ledger: every session and job, newest first
  index.json                            the same, for scripts
  sessions\2026-12-04_MyProject-Opus_1a2b3c4d\
    transcript.jsonl                    complete transcript
    transcript.md                       prompts, replies, one line per tool call
    handoff.md                          present after a handoff
  jobs\2026-12-04_fix-login\
    handoff.md                          planner's instructions to a builder
    report.md                           builder's report
```

- The folder is listed in `.git\info\exclude`, so git ignores it without any committed file changing.
- Transcripts contain everything the session saw, including any secrets it read. Keep the folder out of anything that copies the whole project, such as deploy scripts or zips.
- The backup folder gets `<backup>\<project>\archive` and `<backup>\<project>\memory`. Files are copied when they change. Nothing is deleted from the backup.

## Handoffs

- **Automatic:** only in projects where it is turned on, only when a session finishes a reply, and never for sessions whose name matches `handoff.skipNamePattern` (by default names containing Sonnet, Haiku or builder).
- **Threshold:** 70% of the model's context window. The window is the auto-compact window set for that model in Claude's settings (`modelSettings`). `handoff.tokenLimit` adds a limit in tokens, which is useful with 1,000,000-token models.
- **Waiting for builders:** a session that still expects reports can defer. It is asked again after 5 more points, and at 90% it hands off anyway.
- **The replacement** opens as a Claude tab named `Prefix-Model-date`, reads the handoff, and waits for your go-ahead. The old tab stays open.

## Builder sessions

A planner session can ask for a throwaway builder session for one job, so you do not have to open and name builders by hand.

Builders run headless: the extension starts Claude Code in its non-interactive mode, in the background. There is no chat tab and no terminal, so no first-run setup or trust prompt gets in the way, and the model is the one that was asked for.

1. The planner runs `cm.js job-new <topic>` and writes the builder's instructions to the job folder's `handoff.md`.
2. The planner runs `cm.js job-start <folder>`. The extension asks you to approve, then starts the builder: Sonnet by default, named `Prefix-Model-topic`, in its own git worktree (`<project>\.claude\worktrees\<topic>`, branch `builder/<topic>`).
3. The builder works, writes `report.md` in the job folder, and ends with a summary. The planner waits for that with `cm.js job-wait <folder>`.
4. The planner reviews the work. It can send follow-ups with `cm.js job-send <folder> "<message>"`; the builder keeps its context.
5. `cm.js job-status <folder> done` closes the builder. Its branch, worktree and transcript stay.

`cm.js` is `%USERPROFILE%\.claude-multi\bin\hooks\cm.js`. Jobs and their status are listed in the ledger.

**Watching a builder.** The dashboard lists builders with status and cost; **View** opens a panel showing each step as it happens, with a box to message the builder and a **Stop** button. **Claude Multi: Show a Builder...** opens the same panel. A builder started after you click **Allow** opens its panel by itself.

**What a builder cannot do.** Nobody attends it, so it cannot ask a question or get an approval mid-job. In the default `auto` permission mode, Claude's safety classifier decides each command, and anything refused is reported in the builder's final reply. Reloading or closing the VS Code window stops the builders it is running; the planner is told, and `job-send` continues one from where it stopped.

**Approval.** A session cannot approve its own builder. Each start shows a dialog with the planner, job, model, permission mode and folder. **Claude Multi: Auto-Approve Builder Sessions...** lets starts through without the dialog for 1, 4 or 8 hours, or until you turn it off. This covers every permission mode, including bypass. The allowance is kept in VS Code's own storage, not in a file a session edits.

**Failsafes.** While auto-approve is on, a start goes back to the dialog when any of these is true:

- 5-hour usage is at 80% or more, or 7-day usage at 90% or more
- 3 builders are already running, or 5 were started in the last 10 minutes
- the VS Code window is running as administrator and the allowance was not given in an administrator window (the dialog then offers **Allow and Stop Asking...**, which extends it)

A builder that works for 90 minutes on one turn brings up a notice with **Keep Running**, **Show It** and **Stop It**. **Claude Multi: Stop All Builders** stops every builder in every window and turns auto-approve off. The limits, default model and default permission mode are under `builders` in the config file.

Usage figures come from the status line the installer adds to Claude's settings, which runs only in terminal sessions. Until one has reported, usage is unknown and the usage failsafe does not apply.

This is a guard against builders starting unnoticed, not a security boundary: a session that runs commands without asking could start Claude directly.

## Removing a session

In **Sessions in This Project**, right-click a session and choose **Remove Session...**. It leaves Claude's session list, its archive copy and ledger entry stay, and the original transcript is moved to `%USERPROFILE%\.claude-multi\removed-sessions` rather than deleted. Close the session's tab first.

## Launcher (outside VS Code)

```powershell
.\launcher\claude-multi.ps1                    # menu
.\launcher\claude-multi.ps1 -Group Frontend
.\launcher\claude-multi.ps1 -AutoOpen          # every auto-open project
.\launcher\claude-multi.ps1 -Status
.\launcher\claude-multi.ps1 -CreateShortcuts   # one desktop shortcut per group
```

## Config

`%USERPROFILE%\.claude-multi\config.json` (gear icon on the sidebar). The backup folder and handoff levels can also be set in VS Code Settings under "Claude Multi".

```json
{
  "projectRoots": ["C:\\CodeProjects"],
  "extraProjects": ["C:\\Work\\OtherApp"],
  "exclude": ["^_", "^\\.", "^New folder"],
  "autoOpen": ["C:\\CodeProjects\\MyApp"],
  "groups": { "Frontend": ["C:\\CodeProjects\\WebApp"] },
  "labels": { "C:\\CodeProjects\\MobileApp": "MobileApp" },
  "backupRoot": "C:\\ClaudeArchives",
  "handoff": {
    "projects": ["C:\\CodeProjects\\MyProject"],
    "thresholdPct": 70,
    "hardPct": 90,
    "tokenLimit": 0,
    "skipNamePattern": "sonn?et|haiku|builder"
  }
}
```

## How it works

- Each window writes a status file to `.claude-multi\windows\` every 3 seconds. The sidebar, dashboard and launcher read those files.
- Requests to a window (open Claude, start a session) are files in `.claude-multi\requests\`, picked up within 3 seconds or at startup.
- Claude Code runs `bin\hooks\hook.js` on Stop, SessionEnd and PreCompact. It archives the transcript, records the session's context level in `.claude-multi\sessions\`, and on Stop may ask the session to hand off. Errors go to `.claude-multi\hook.log` and never interrupt a session.
- Logs for the extension are in **Output → Claude Multi**.
