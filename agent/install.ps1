# Installs, switches, and removes the Cresset desktop agent on this Windows machine. Run with PowerShell 7:
#   pwsh -File agent/install.ps1 -Action Install -Machine alpha -Url https://cresset.example.com -TokenKey CRESSET_AGENT_ALPHA_TOKEN
#       Install again at any time to update the files. An existing config.json is merged, not replaced, so intake, investigation, and collector settings stay.
#   pwsh -File agent/install.ps1 -Action Off        (the agent stays running, answers toasts with agent_off, and shows nothing)
#   pwsh -File agent/install.ps1 -Action On
#   pwsh -File agent/install.ps1 -Action Hold       (keeps accepting events into the spool but sends none to Cresset)
#   pwsh -File agent/install.ps1 -Action Release    (sends the held events, oldest first)
#   pwsh -File agent/install.ps1 -Action Collector -Name eventlog -State on    (or notifications; -State off; restarts the agent)
#   pwsh -File agent/install.ps1 -Action Investigations -State off             (the agent claims no investigation until switched on again)
#   pwsh -File agent/install.ps1 -Action NotificationAccess                    (asks Windows to let the agent read notification history; run it yourself, once)
#   pwsh -File agent/install.ps1 -Action Disable    (stops the task and keeps it from starting at sign-in)
#   pwsh -File agent/install.ps1 -Action Uninstall  (removes the task and the installed files; keeps the config, spool, and log)
# The files are copied to %LOCALAPPDATA%\cresset-agent, so the task never runs out of a repository. The task starts at sign-in in your own session
# through conhost --headless, which opens no window. The loopback intake secret is created on first install in %APPDATA%\cresset-agent\intake.secret
# and is readable by your account only; this script never prints it.
param(
  [Parameter(Mandatory = $true)][ValidateSet('Install', 'On', 'Off', 'Hold', 'Release', 'Collector', 'Investigations', 'NotificationAccess', 'Disable', 'Enable', 'Uninstall', 'Status')][string]$Action,
  [string]$Machine,
  [string]$Url,
  [string]$TokenKey,
  [string[]]$SecretCommand,
  [ValidateSet('eventlog', 'notifications')][string]$Name,
  [ValidateSet('on', 'off')][string]$State
)
$ErrorActionPreference = 'Stop'
$taskName = 'Cresset Agent'
$home1 = Join-Path $env:LOCALAPPDATA 'cresset-agent'
$config = Join-Path $env:APPDATA 'cresset-agent'
$offFile = Join-Path $config 'off'
$holdFile = Join-Path $config 'hold'
$noInvestigationsFile = Join-Path $config 'no-investigations'
$configFile = Join-Path $config 'config.json'
$switchFile = Join-Path $config 'collectors.json'
$secretFile = Join-Path $config 'intake.secret'
$source = $PSScriptRoot
$utf8 = New-Object System.Text.UTF8Encoding($false)
$manifest = '.install-manifest'

function Stop-Agent {
  # End the task instance first: with MultipleInstances IgnoreNew, a task that still counts as running would swallow the next start.
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*$home1*cresset-agent.mjs*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
}

function Restart-Agent {
  Stop-Agent
  Start-ScheduledTask -TaskName $taskName
}

function New-IntakeSecret($path) {
  if (Test-Path -LiteralPath $path) { return }
  $bytes = New-Object byte[] 36
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  $text = [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_')
  [System.IO.File]::WriteAllText($path, $text, $utf8)
  # Only this account may read it: no inherited permissions, no other group.
  & icacls.exe $path /inheritance:r /grant:r "$($env:USERNAME):F" | Out-Null
  if ($LASTEXITCODE -ne 0) { Remove-Item -LiteralPath $path -Force; throw 'Could not restrict the intake secret to your account, so it was not kept.' }
}

function Get-InstallFiles {
  Get-ChildItem -LiteralPath $source -File | Where-Object { $_.Extension -in '.mjs', '.ps1' -and $_.Name -ne 'install.ps1' }
}

function New-InstallStage($parent) {
  $path = Join-Path $parent ('.cresset-install-' + [Guid]::NewGuid().ToString('N'))
  [System.IO.Directory]::CreateDirectory($path).FullName
}

function Test-AgentConfig($programDir, $configDir) {
  $previousHome = $env:CRESSET_AGENT_HOME
  try {
    $env:CRESSET_AGENT_HOME = $configDir
    & $node (Join-Path $programDir 'cresset-agent.mjs') --check
    if ($LASTEXITCODE -ne 0) { throw "The agent could not read its config or token (exit $LASTEXITCODE). Nothing was registered." }
  } finally {
    $env:CRESSET_AGENT_HOME = $previousHome
  }
}

function Publish-Program($programDir, $files) {
  [System.IO.Directory]::CreateDirectory($home1) | Out-Null
  $manifestStage = New-InstallStage $home1
  try {
    $candidateManifest = Join-Path $manifestStage $manifest
    [System.IO.File]::WriteAllLines($candidateManifest, [string[]]$files.Name, $utf8)
    foreach ($file in $files) {
      if ($programDir) {
        [System.IO.File]::Move((Join-Path $programDir $file.Name), (Join-Path $home1 $file.Name), $true)
      } else {
        Copy-Item -LiteralPath $file.FullName -Force -Destination $home1
      }
    }
    [System.IO.File]::Move($candidateManifest, (Join-Path $home1 $manifest), $true)
  } finally {
    [System.IO.Directory]::Delete($manifestStage, $true)
  }
}

function Remove-ProgramFiles {
  $folder = Get-Item -LiteralPath $home1 -Force -ErrorAction SilentlyContinue
  if (-not $folder) { return 0 }
  if (-not $folder.PSIsContainer -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return 1 }

  $record = Get-Item -LiteralPath (Join-Path $home1 $manifest) -Force -ErrorAction SilentlyContinue
  $names = if (-not $record) {
    (Get-InstallFiles).Name
  } elseif ($record -is [IO.FileInfo] -and -not ($record.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    Get-Content -LiteralPath $record.FullName
  }
  foreach ($name in $names) {
    if (-not $name -or $name.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0 -or [IO.Path]::GetExtension($name) -notin '.mjs', '.ps1') { continue }
    $file = Get-Item -LiteralPath (Join-Path $home1 $name) -Force -ErrorAction SilentlyContinue
    if ($file -is [IO.FileInfo] -and -not ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      Remove-Item -LiteralPath $file.FullName -Force
    }
  }
  if ($record -is [IO.FileInfo] -and -not ($record.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    Remove-Item -LiteralPath $record.FullName -Force
  }
  $retained = @(Get-ChildItem -LiteralPath $home1 -Force).Count
  if ($retained -eq 0) { [System.IO.Directory]::Delete($home1) }
  return $retained
}

function Read-Switches {
  $switches = [ordered]@{ eventlog = $false; notifications = $false }
  if (Test-Path $switchFile) {
    try {
      $raw = Get-Content -Raw $switchFile | ConvertFrom-Json
      foreach ($key in @('eventlog', 'notifications')) { if ($raw.$key -eq $true) { $switches[$key] = $true } }
    } catch { }
  }
  return $switches
}

switch ($Action) {
  'Install' {
    $reinstall = Test-Path -LiteralPath $configFile -PathType Leaf
    if (-not $reinstall) { New-Item -ItemType Directory -Force $home1, $config | Out-Null }
    $settings = [ordered]@{}
    if ($reinstall) {
      $existing = Get-Content -Raw -LiteralPath $configFile | ConvertFrom-Json -AsHashtable
      foreach ($key in $existing.Keys) { $settings[$key] = $existing[$key] }
    }
    if ($Machine) { $settings['machine'] = $Machine }
    if ($Url) { $settings['url'] = $Url }
    if ($TokenKey) { $settings['token_key'] = $TokenKey }
    if ($SecretCommand) { $settings['secret_command'] = $SecretCommand }
    foreach ($need in @('machine', 'url', 'token_key')) { if (-not $settings.Contains($need)) { throw "Install needs -Machine, -Url, and -TokenKey the first time (missing $need)." } }
    if ($settings['machine'] -cnotmatch '^[a-z0-9][a-z0-9-]{0,30}$') { throw 'Machine must be lowercase letters, digits, and hyphens.' }
    $node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
    if (-not $node -or $node -notlike '*.exe') { throw 'node.exe was not found on PATH.' }
    $files = @(Get-InstallFiles)
    $configJson = $settings | ConvertTo-Json -Depth 8
    if ($reinstall) {
      $stage = New-InstallStage (Split-Path -Parent $config)
      try {
        $candidateConfig = Join-Path $stage 'config.json'
        $candidateSecret = Join-Path $stage 'intake.secret'
        foreach ($file in $files) { Copy-Item -LiteralPath $file.FullName -Destination $stage }
        [System.IO.File]::WriteAllText($candidateConfig, $configJson, $utf8)
        Set-Acl -LiteralPath $candidateConfig -AclObject (Get-Acl -LiteralPath $configFile)
        if (Test-Path -LiteralPath $secretFile) {
          Copy-Item -LiteralPath $secretFile -Destination $candidateSecret
          Set-Acl -LiteralPath $candidateSecret -AclObject (Get-Acl -LiteralPath $secretFile)
        } else {
          New-IntakeSecret $candidateSecret
        }
        Test-AgentConfig $stage $stage

        Publish-Program $stage $files
        [System.IO.File]::Move($candidateConfig, $configFile, $true)
        if (-not (Test-Path -LiteralPath $secretFile)) { [System.IO.File]::Move($candidateSecret, $secretFile) }
        Remove-Item -LiteralPath $offFile -Force -ErrorAction SilentlyContinue
      } finally {
        [System.IO.Directory]::Delete($stage, $true)
      }
    } else {
      Publish-Program $null $files
      [System.IO.File]::WriteAllText($configFile, $configJson, $utf8)
      New-IntakeSecret $secretFile
      Remove-Item -LiteralPath $offFile -Force -ErrorAction SilentlyContinue
      Test-AgentConfig $home1 $config
    }
    $conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
    $act = New-ScheduledTaskAction -Execute $conhost -Argument ('--headless "' + $node + '" "' + (Join-Path $home1 'cresset-agent.mjs') + '"')
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
    $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $taskName -Action $act -Trigger $trigger -Principal $principal -Settings $set -Force | Out-Null
    Stop-Agent
    Start-ScheduledTask -TaskName $taskName
    Write-Output "Installed the task '$taskName' for machine $($settings['machine']) and started it."
  }
  'On' { Remove-Item -Force $offFile -ErrorAction SilentlyContinue; Write-Output 'The agent will show toasts again within 30 seconds.' }
  'Off' { New-Item -ItemType Directory -Force $config | Out-Null; New-Item -ItemType File -Force $offFile | Out-Null; Write-Output 'The agent will stop showing toasts within 30 seconds.' }
  'Hold' { New-Item -ItemType Directory -Force $config | Out-Null; New-Item -ItemType File -Force $holdFile | Out-Null; Write-Output 'The agent keeps accepting events into its spool and sends none until you run -Action Release.' }
  'Release' { Remove-Item -Force $holdFile -ErrorAction SilentlyContinue; Write-Output 'The agent sends its spooled events again, oldest first.' }
  'Collector' {
    if (-not $Name -or -not $State) { throw 'Collector needs -Name (eventlog or notifications) and -State (on or off).' }
    New-Item -ItemType Directory -Force $config | Out-Null
    $switches = Read-Switches
    $switches[$Name] = ($State -eq 'on')
    [System.IO.File]::WriteAllText($switchFile, ($switches | ConvertTo-Json -Compress), $utf8)
    if ($State -eq 'on') {
      # Switching on starts from now: whatever happened while it was off is not replayed.
      Remove-Item -Force (Join-Path $config 'eventlog-cursor.json'), (Join-Path $config 'notifications-seen.json') -ErrorAction SilentlyContinue
    }
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { Restart-Agent }
    Write-Output "The $Name collector is now $State. A collector with no allowlist in config.json or no token stays idle; run -Action Status to see."
  }
  'Investigations' {
    if (-not $State) { throw 'Investigations needs -State on or off.' }
    New-Item -ItemType Directory -Force $config | Out-Null
    if ($State -eq 'off') { New-Item -ItemType File -Force $noInvestigationsFile | Out-Null; Write-Output 'The agent claims no investigation within 60 seconds.' }
    else { Remove-Item -Force $noInvestigationsFile -ErrorAction SilentlyContinue; Write-Output 'The agent claims requested investigations again if a handler is set in config.json.' }
  }
  'NotificationAccess' {
    # Windows asks the person at the keyboard. The agent never makes this request itself.
    $ps51 = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    & $ps51 -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $source 'notifications.ps1') -RequestAccess
  }
  'Disable' { Disable-ScheduledTask -TaskName $taskName | Out-Null; Stop-Agent; Write-Output 'The task is disabled and the agent is stopped.' }
  'Enable' { Enable-ScheduledTask -TaskName $taskName | Out-Null; Start-ScheduledTask -TaskName $taskName; Write-Output 'The task is enabled and started.' }
  'Uninstall' {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    Stop-Agent
    $retained = Remove-ProgramFiles
    Write-Output "Removed the task and $home1. The config, spool, and log in $config were kept."
    if ($retained -gt 0) { Write-Output "Left $retained entries at $home1." }
  }
  'Status' {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    $running = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*cresset-agent.mjs*" }).Count
    Write-Output ("task: " + ($(if ($task) { $task.State } else { 'not installed' })) + "; toast off switch: " + (Test-Path $offFile) + "; hold: " + (Test-Path $holdFile) + "; investigations switched off: " + (Test-Path $noInvestigationsFile) + "; agent processes: $running")
    $switches = Read-Switches
    Write-Output ("collector switches: eventlog " + $(if ($switches.eventlog) { 'on' } else { 'off' }) + ", notifications " + $(if ($switches.notifications) { 'on' } else { 'off' }))
    $agent = Join-Path $home1 'cresset-agent.mjs'
    if (Test-Path $agent) {
      & node $agent --check
      & node $agent spool
    }
  }
}
