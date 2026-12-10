# Closes the toast the agent showed for one event. Run by cresset-agent.mjs under Windows PowerShell 5.1, which can load the WinRT toast types.
param(
  [Parameter(Mandatory = $true)][string]$Tag
)
$ErrorActionPreference = 'Stop'
if ($Tag -notmatch '^[a-f0-9-]{36}$') { exit 1 }

[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]

# The same identity toast.ps1 shows toasts under; History.Remove only reaches toasts shown by that identity.
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::History.Remove($Tag, 'cresset', $appId)
