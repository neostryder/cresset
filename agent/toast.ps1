# Shows one Windows toast. Run by cresset-agent.mjs under Windows PowerShell 5.1, which can load the WinRT toast types; PowerShell 7 cannot.
# The text arrives as base64 so no quoting changes it.
# With -WaitS the script stays alive after the toast shows and prints "clicked" if the owner clicks the toast. It prints "shown" as soon as the toast is up.
# Where a link comes with -WaitS, the link opens from an Open button, since a click on the toast itself means "I have seen this".
param(
  [Parameter(Mandatory = $true)][string]$Title64,
  [string]$Body64 = '',
  [string]$Link64 = '',
  [string]$Level = 'info',
  [string]$Tag = '',
  [int]$WaitS = 0
)
$ErrorActionPreference = 'Stop'

function Decode([string]$Text) {
  if ([string]::IsNullOrEmpty($Text)) { return '' }
  return [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($Text))
}

$title = [System.Security.SecurityElement]::Escape((Decode $Title64))
$body = [System.Security.SecurityElement]::Escape((Decode $Body64))
$link = Decode $Link64
$listen = ($WaitS -gt 0) -and ($Tag -match '^[a-f0-9-]{36}$')

[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]

$duration = if ($Level -eq 'critical' -or $Level -eq 'error') { 'long' } else { 'short' }
$launch = ''
$actions = ''
if ($link -match '^https://') {
  $escaped = [System.Security.SecurityElement]::Escape($link)
  if ($listen) { $actions = '<actions><action content="Open" activationType="protocol" arguments="' + $escaped + '"/></actions>' }
  else { $launch = ' activationType="protocol" launch="' + $escaped + '"' }
}
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml("<toast duration=`"$duration`"$launch><visual><binding template=`"ToastGeneric`"><text>$title</text><text>$body</text></binding></visual>$actions</toast>")

# The registered identity of Windows PowerShell, so the toast needs no shortcut or app registration.
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
# The tag is the event id, so the same event's toast can be closed later when the owner handles it somewhere else.
if ($Tag -match '^[a-f0-9-]{36}$') { $toast.Tag = $Tag; $toast.Group = 'cresset' }
if ($listen) {
  # Windows PowerShell cannot subscribe to WinRT events itself, so a small compiled handler records the click and the script polls it.
  Add-Type -TypeDefinition 'public static class CressetClick { public static volatile bool Clicked; public static void On(object sender, object args) { Clicked = true; } }'
  $handlerType = [Windows.Foundation.TypedEventHandler[Windows.UI.Notifications.ToastNotification, System.Object]]
  [void]$toast.add_Activated([System.Delegate]::CreateDelegate($handlerType, [CressetClick].GetMethod('On')))
}
$notifier.Show($toast)
if ($listen) {
  [Console]::Out.WriteLine('shown')
  [Console]::Out.Flush()
  $deadline = [DateTime]::UtcNow.AddSeconds($WaitS)
  while (-not [CressetClick]::Clicked -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 250 }
  if ([CressetClick]::Clicked) {
    [Console]::Out.WriteLine('clicked')
    [Console]::Out.Flush()
  }
}
