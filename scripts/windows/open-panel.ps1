# open-panel.ps1 - opens the superagent panel in its own full-screen window.
#
# The panel needs a URL token, and that token changes on every restart. Reading it from the service's own log is the
# only place it exists: nothing writes it to the state directory and the management API answers 403 without it. So this
# finds the log of the process that is actually listening, rather than the newest log, because a failed start also
# writes one.
#
# The window is an Edge app window: no address bar, no tab strip, its own taskbar entry. That is what makes it look
# like part of the desktop rather than a browser visit, and it needs no plugin of its own.
param(
    [string]$State = 'E:\dsh\state\superagent',
    [string]$Logs = 'E:\dsh\logs',
    [string]$Repo = 'E:\dsh\dsh-superagent',
    [int]$Port = 3082,
    [string]$Profile = 'superagent',
    # Start the service first when nothing is listening; without it this only opens a window over whatever runs.
    [switch]$Start,
    # Window size, so a smaller screen does not open something off the edge.
    [int]$Width = 1600,
    [int]$Height = 1000
)
$ErrorActionPreference = 'Stop'
$Edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'

function Get-ListeningProcess {
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($null -eq $conn) { return $null }
    return @($conn)[0].OwningProcess
}

if ($null -eq (Get-ListeningProcess)) {
    if ($Start) {
        $starter = Join-Path $Repo 'scripts\windows\start-hidden.ps1'
        if (-not (Test-Path $starter)) { Write-Output "cannot start: $starter is missing"; exit 1 }
        # NoWait: this window is about to poll the service itself, and the starter's own wait can last minutes.
        & powershell -NoProfile -ExecutionPolicy Bypass -File $starter -Repo $Repo -State $State -Logs $Logs -Profile $Profile -NoWait | Out-Null
    } else {
        Write-Output ("nothing is listening on {0}; run with -Start to bring the service up" -f $Port)
        exit 1
    }
}

# Wait for the port, because a just-spawned service needs time to migrate its database before it answers.
for ($i = 0; $i -lt 60; $i++) {
    if ($null -ne (Get-ListeningProcess)) { break }
    Start-Sleep -Seconds 2
}
if ($null -eq (Get-ListeningProcess)) { Write-Output ("service did not claim port {0} within 120s" -f $Port); exit 1 }

# The token belongs to the log of the process that owns the port. Its command line redirects the whole session to one
# file, so that is the only log this instance writes and the only one whose last token is current.
$convert = Get-CimInstance Win32_Process -Filter "Name = 'cmd.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match ('--profile\s+' + [regex]::Escape($Profile) + '\s') } |
    Select-Object -First 1
$log = $null
if ($null -ne $convert -and $convert.CommandLine -match '>>\s*"([^"]+)\.?') { $log = $Matches[1] }
if ($null -eq $log) {
    # No wrapper found: fall back to the newest log that actually holds a token.
    $log = Get-ChildItem (Join-Path $Logs 'superagent-*.out.log') -ErrorAction SilentlyContinue |
        Where-Object { Select-String -Path $_.FullName -Pattern 'dsh web:\s+http' -Quiet } |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if ($null -eq $log -or -not (Test-Path $log)) { Write-Output 'cannot find the service log to read its token'; exit 1 }

$token = $null
foreach ($line in (Get-Content $log -ErrorAction SilentlyContinue)) {
    if ($line -match 'dsh web:\s+http\S*[?&]token=([A-Za-z0-9_\-]+)') { $token = $Matches[1] }
}
if ($null -eq $token) { Write-Output ("no token in {0}; the service may have failed to start" -f $log); exit 1 }

$url = "http://127.0.0.1:$Port/?token=$token"
if (-not (Test-Path $Edge)) { Write-Output "Edge is not at $Edge"; exit 1 }

# Accuracy matters here: a browser window with the wrong token shows a 403 and looks like a broken deployment.
Start-Process -FilePath $Edge -ArgumentList @(
    "--app=$url",
    "--window-size=$Width,$Height",
    "--window-position=40,40",
    "--no-first-run",
    "--no-default-browser-check"
)
Write-Output $url
