<#
.SYNOPSIS
  Open VS Code project windows with Claude Code, outside VS Code.

.DESCRIPTION
  Reads %USERPROFILE%\.claude-multi\config.json, the same file the Claude Multi-Project
  extension uses. For each project it leaves an "open Claude" request, then runs `code <folder>`.
  The extension in that window picks up the request and opens a Claude tab. If the window is
  already open, VS Code just focuses it and Claude opens there.

.EXAMPLE
  .\claude-multi.ps1                      # menu: pick a group
  .\claude-multi.ps1 -Group Frontend      # open every project in the group
  .\claude-multi.ps1 -AutoOpen            # open every project on the auto-open list
  .\claude-multi.ps1 -Project C:\CodeProjects\MyApp
  .\claude-multi.ps1 -Status              # which windows are open, with Claude or not
  .\claude-multi.ps1 -CreateShortcuts     # one desktop shortcut per group
#>
[CmdletBinding(DefaultParameterSetName = 'Menu')]
param(
  [Parameter(ParameterSetName = 'Group', Mandatory)] [string]$Group,
  [Parameter(ParameterSetName = 'Project', Mandatory)] [string[]]$Project,
  [Parameter(ParameterSetName = 'Auto', Mandatory)] [switch]$AutoOpen,
  [Parameter(ParameterSetName = 'Status', Mandatory)] [switch]$Status,
  [Parameter(ParameterSetName = 'Shortcuts', Mandatory)] [switch]$CreateShortcuts,
  [switch]$NoClaude,
  [int]$DelaySeconds = 2
)

$ErrorActionPreference = 'Stop'
$Root = if ($env:CLAUDE_MULTI_HOME) { $env:CLAUDE_MULTI_HOME } else { Join-Path $env:USERPROFILE '.claude-multi' }
$ConfigPath = Join-Path $Root 'config.json'
$ReqDir = Join-Path $Root 'requests'
$WinDir = Join-Path $Root 'windows'

function Get-Config {
  if (-not (Test-Path $ConfigPath)) {
    throw "No config at $ConfigPath. Open VS Code once with the Claude Multi-Project extension installed to create it."
  }
  Get-Content $ConfigPath -Raw | ConvertFrom-Json
}

# Must match normalize() + keyOf() in store.js.
function Get-ProjectKey([string]$Path) {
  $n = [IO.Path]::GetFullPath($Path).Replace('/', '\').TrimEnd('\').ToLowerInvariant()
  $sha = [Security.Cryptography.SHA1]::Create()
  $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($n))
  (-join ($hash | ForEach-Object { $_.ToString('x2') })).Substring(0, 12)
}

function Open-Project([string]$Path) {
  if (-not (Test-Path $Path -PathType Container)) { Write-Warning "Skipping missing folder: $Path"; return }
  if (-not $NoClaude) {
    New-Item -ItemType Directory -Force $ReqDir | Out-Null
    $req = @{ action = 'openClaude'; path = $Path; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText((Join-Path $ReqDir "$(Get-ProjectKey $Path).json"), $req)
  }
  Write-Host "Opening $Path"
  & code $Path
}

function Open-Many([string[]]$Paths) {
  $i = 0
  foreach ($p in $Paths) {
    if ($i++ -gt 0) { Start-Sleep -Seconds $DelaySeconds }
    Open-Project $p
  }
}

function Get-Groups($cfg) {
  $g = [ordered]@{}
  if ($cfg.groups) { foreach ($prop in $cfg.groups.PSObject.Properties) { $g[$prop.Name] = @($prop.Value) } }
  $g
}

function Show-Status {
  $rows = @()
  if (Test-Path $WinDir) {
    foreach ($f in Get-ChildItem $WinDir -Filter *.json) {
      try { $hb = Get-Content $f.FullName -Raw | ConvertFrom-Json } catch { continue }
      $alive = $null -ne (Get-Process -Id $hb.pid -ErrorAction SilentlyContinue)
      $age = ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $hb.updated) / 1000
      if (-not $alive -or $age -gt 20) { continue }
      $rows += [pscustomobject]@{
        Project = $hb.name
        Claude  = if ($hb.claudeTabs -gt 0) { "open ($($hb.claudeTabs))" } else { $hb.claudeStatus }
        Auto    = if ($hb.autoOpen) { 'yes' } else { '' }
        Folder  = ($hb.folders -join ', ')
      }
    }
  }
  if ($rows) { $rows | Sort-Object Project | Format-Table -AutoSize } else { Write-Host 'No VS Code windows are reporting.' }
}

function New-GroupShortcuts($cfg) {
  $desktop = [Environment]::GetFolderPath('Desktop')
  $shell = New-Object -ComObject WScript.Shell
  $script = $PSCommandPath
  foreach ($name in (Get-Groups $cfg).Keys) {
    $safe = ($name -replace '[\\/:*?"<>|]', '_')
    $lnk = $shell.CreateShortcut((Join-Path $desktop "Claude - $safe.lnk"))
    $lnk.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
    $lnk.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`" -Group `"$name`""
    $lnk.IconLocation = "$env:LOCALAPPDATA\Programs\Microsoft VS Code\Code.exe,0"
    if (Test-Path "$env:ProgramFiles\Microsoft VS Code\Code.exe") { $lnk.IconLocation = "$env:ProgramFiles\Microsoft VS Code\Code.exe,0" }
    $lnk.Save()
    Write-Host "Created shortcut: Claude - $safe"
  }
}

$cfg = Get-Config
switch ($PSCmdlet.ParameterSetName) {
  'Group' {
    $groups = Get-Groups $cfg
    $match = $groups.Keys | Where-Object { $_ -ieq $Group } | Select-Object -First 1
    if (-not $match) { throw "No group named '$Group'. Groups: $($groups.Keys -join ', ')" }
    Open-Many $groups[$match]
  }
  'Project' { Open-Many $Project }
  'Auto' { Open-Many @($cfg.autoOpen) }
  'Status' { Show-Status }
  'Shortcuts' { New-GroupShortcuts $cfg }
  'Menu' {
    $groups = Get-Groups $cfg
    $names = @($groups.Keys)
    Write-Host ''
    for ($i = 0; $i -lt $names.Count; $i++) {
      Write-Host ("  {0}) {1}  ({2} projects)" -f ($i + 1), $names[$i], $groups[$names[$i]].Count)
    }
    Write-Host ("  A) Every auto-open project  ({0})" -f @($cfg.autoOpen).Count)
    Write-Host '  S) Status'
    Write-Host ''
    $choice = Read-Host 'Open which?'
    if ($choice -match '^[Aa]$') { Open-Many @($cfg.autoOpen) }
    elseif ($choice -match '^[Ss]$') { Show-Status }
    elseif ($choice -match '^\d+$' -and [int]$choice -ge 1 -and [int]$choice -le $names.Count) { Open-Many $groups[$names[[int]$choice - 1]] }
    elseif ($choice) { Write-Warning "Unknown choice: $choice" }
  }
}
