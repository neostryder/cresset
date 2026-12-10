# Reads the current user's toast notification history for the Cresset agent. Run under Windows PowerShell 5.1, which can load the notification types.
# It never asks Windows for permission on its own: it only reports the access status. The owner grants access by running install.ps1 -Action NotificationAccess.
# -Apps64 is base64 JSON: a list of { id, text }. Only those app ids are returned, and a notification's text is returned only where text is true.
param(
  [string]$Apps64 = '',
  [switch]$RequestAccess
)
$ErrorActionPreference = 'Stop'

function Write-Result($status, $ignored, $items) {
  $json = ConvertTo-Json -Compress -Depth 5 -InputObject ([ordered]@{ status = $status; ignored = $ignored; items = @($items) })
  # Escape every non-ASCII character so the console encoding cannot change the text.
  $json = [regex]::Replace($json, '[^\x00-\x7F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
  [Console]::Out.WriteLine($json)
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [void][Windows.UI.Notifications.Management.UserNotificationListener, Windows.UI.Notifications.Management, ContentType = WindowsRuntime]
  [void][Windows.UI.Notifications.NotificationKinds, Windows.UI.Notifications, ContentType = WindowsRuntime]
  $listener = [Windows.UI.Notifications.Management.UserNotificationListener]::Current
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
  function Await($operation, [Type]$type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    [void]$task.Wait(15000)
    $task.Result
  }

  if ($RequestAccess) {
    $answer = Await ($listener.RequestAccessAsync()) ([Windows.UI.Notifications.Management.UserNotificationListenerAccessStatus])
    Write-Result ([string]$answer) 0 @()
    exit 0
  }

  $status = [string]$listener.GetAccessStatus()
  if ($status -ne 'Allowed') { Write-Result $status 0 @(); exit 0 }

  $apps = @{}
  if ($Apps64 -ne '') {
    $decoded = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($Apps64))
    foreach ($app in (ConvertFrom-Json $decoded)) { $apps[[string]$app.id] = [bool]$app.text }
  }

  $list = Await ($listener.GetNotificationsAsync([Windows.UI.Notifications.NotificationKinds]::Toast)) ([System.Collections.Generic.IReadOnlyList[Windows.UI.Notifications.UserNotification]])
  $items = New-Object System.Collections.ArrayList
  $ignored = 0
  foreach ($note in $list) {
    $appId = [string]$note.AppInfo.AppUserModelId
    $match = $null
    foreach ($key in $apps.Keys) { if ([string]::Equals($key, $appId, [System.StringComparison]::OrdinalIgnoreCase)) { $match = $key } }
    if ($null -eq $match) { $ignored++; continue }
    $title = ''
    $body = ''
    if ($apps[$match]) {
      $binding = $note.Notification.Visual.Bindings | Select-Object -First 1
      if ($binding) {
        $texts = @($binding.GetTextElements() | ForEach-Object { $_.Text })
        if ($texts.Count -gt 0) { $title = [string]$texts[0] }
        if ($texts.Count -gt 1) { $body = ($texts[1..($texts.Count - 1)] -join "`n") }
      }
    }
    [void]$items.Add([ordered]@{ app = $appId; id = [string]$note.Id; time = $note.CreationTime.ToUniversalTime().ToString('o'); title = $title; body = $body })
  }
  Write-Result $status $ignored $items
} catch {
  Write-Result 'Error' 0 @()
  exit 0
}
