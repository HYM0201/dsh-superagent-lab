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
    # How long a just-started service may take to claim the port before this reports a failure.
    #
    # 300s, not the 120s this used to allow: a cold start on this machine has been measured at 222s from process
    # creation to ready, with the port claimed at roughly 170s. A 120s window could not outlast a single cold start,
    # so every launch after a reboot failed here — silently, because the shortcut hides this window.
    [int]$WaitSeconds = 300,
    # Window size, so a smaller screen does not open something off the edge.
    [int]$Width = 1600,
    [int]$Height = 1000
)
$ErrorActionPreference = 'Stop'
$Edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$ErrorLog = Join-Path $Logs 'panel-last-error.log'

# The shortcut runs this with -WindowStyle Hidden, so a failure that only prints and exits looks exactly like a
# double-click that did nothing. Every failure therefore leaves a line in a file and opens that file: a person
# standing in front of the screen gets the reason instead of silence.
function Fail([string]$Message) {
    Write-Output $Message
    try {
        New-Item -ItemType Directory -Force -Path $Logs | Out-Null
        '{0} {1}' -f (Get-Date -Format 'o'), $Message | Out-File -FilePath $ErrorLog -Encoding utf8 -Append
        Start-Process -FilePath 'notepad.exe' -ArgumentList ('"' + $ErrorLog + '"')
    } catch { }
    exit 1
}

trap { Fail ('unexpected error: ' + $_.Exception.Message) }

function Get-ListeningProcess {
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($null -eq $conn) { return $null }
    return @($conn)[0].OwningProcess
}

if ($null -eq (Get-ListeningProcess)) {
    if ($Start) {
        $starter = Join-Path $Repo 'scripts\windows\start-hidden.ps1'
        if (-not (Test-Path $starter)) { Fail "cannot start: $starter is missing" }
        # NoWait: this window is about to poll the service itself, and the starter's own wait can last minutes.
        & powershell -NoProfile -ExecutionPolicy Bypass -File $starter -Repo $Repo -State $State -Logs $Logs -Profile $Profile -NoWait | Out-Null
    } else {
        Fail ("nothing is listening on {0}; run with -Start to bring the service up" -f $Port)
    }
}

# Wait for the port, because a just-spawned service needs time to migrate its database before it answers.
for ($i = 0; $i -lt [math]::Ceiling($WaitSeconds / 2); $i++) {
    if ($null -ne (Get-ListeningProcess)) { break }
    Start-Sleep -Seconds 2
}
if ($null -eq (Get-ListeningProcess)) { Fail ("service did not claim port {0} within {1}s" -f $Port, $WaitSeconds) }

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
if ($null -eq $log -or -not (Test-Path $log)) { Fail 'cannot find the service log to read its token' }

$token = $null
foreach ($line in (Get-Content $log -ErrorAction SilentlyContinue)) {
    if ($line -match 'dsh web:\s+http\S*[?&]token=([A-Za-z0-9_\-]+)') { $token = $Matches[1] }
}
if ($null -eq $token) { Fail ("no token in {0}; the service may have failed to start" -f $log) }

$url = "http://127.0.0.1:$Port/?token=$token"
if (-not (Test-Path $Edge)) { Fail "Edge is not at $Edge" }

# Accuracy matters here: a browser window with the wrong token shows a 403 and looks like a broken deployment.
Start-Process -FilePath $Edge -ArgumentList @(
    "--app=$url",
    "--window-size=$Width,$Height",
    "--window-position=40,40",
    "--no-first-run",
    "--no-default-browser-check"
)
Write-Output $url
