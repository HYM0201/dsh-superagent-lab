# start-hidden.ps1 - replaces upstream scripts/dsh-superagent start (tmux new-session)
# Idempotent. Also recovers the two Windows-specific failure modes that upstream
# never has to handle: orphaned node processes and a lock directory left behind
# by a process that was killed instead of receiving SIGINT.
#
# Every path, address, and time limit is a parameter so a test can point them at its own scratch state, and so a
# deployment on another machine does not need to edit this file. The defaults are this machine's deployment.
param(
    [string]$Repo = 'E:\dsh\dsh-superagent',
    [string]$State = 'E:\dsh\state\superagent',
    [string]$Logs = 'E:\dsh\logs',
    [string]$Url = 'http://127.0.0.1:3082/orchestrator/api/state',
    # How long a startup may take before this reports a failure. First runs initialise state and migrate SQLite,
    # which on this machine has taken longer than the 75 seconds the earlier version allowed.
    [int]$TimeoutSec = 180,
    # How long an existing node process may take to claim the port before it is treated as an orphan.
    [int]$GraceSeconds = 120,
    [string]$Profile = 'superagent',
    # Return as soon as the process is created, instead of waiting for it to answer the management API.
    #
    # Waiting is the right default: a caller wants to know the deployment is up, and it catches a startup that hangs.
    # A caller that starts the service and then polls it itself — a test, or an agent driving the panel — cannot afford
    # to be blocked for up to `TimeoutSec`, and `-NoWait` is how it says so.
    [switch]$NoWait
)
$ErrorActionPreference = 'Stop'
$DshExe = Join-Path $env:APPDATA 'npm\dsh.cmd'
$Lock   = "$State.lock"
$Marker = Join-Path $State 'manually-stopped'

New-Item -ItemType Directory -Force -Path $Logs | Out-Null
New-Item -ItemType Directory -Force -Path $State | Out-Null

function Get-State {
    try {
        return Invoke-RestMethod -Uri $Url -Headers @{ 'x-orchestrator-request' = '1' } -TimeoutSec 3
    } catch {
        return $null
    }
}

function Get-ServiceProcesses {
    return @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object { $_.CommandLine -match ('--profile\s+' + [regex]::Escape($Profile) + '\s') })
}

if (Test-Path $Marker) {
    Write-Output 'intentional stop is active; refusing to start'
    exit 0
}

if ($null -ne (Get-State)) {
    Write-Output 'already running; no duplicate started'
    exit 0
}

# A process that owns the port or has been up past the grace period but still
# does not answer the management API is broken: it holds the lock and serves
# nothing. Upstream never needs this because SIGINT lets it exit cleanly.
$now = Get-Date
$portOwners = @()
$conn = Get-NetTCPConnection -LocalPort 3082 -State Listen -ErrorAction SilentlyContinue
if ($null -ne $conn) { $portOwners = @($conn | ForEach-Object { $_.OwningProcess }) }

foreach ($proc in Get-ServiceProcesses) {
    $age = ($now - $proc.CreationDate).TotalSeconds
    $ownsPort = $portOwners -contains $proc.ProcessId
    if ($ownsPort -or $age -gt $GraceSeconds) {
        Write-Output ("stopping broken pid={0} (up {1:n0}s, ownsPort={2})" -f $proc.ProcessId, $age, $ownsPort)
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    }
}

Start-Sleep -Seconds 2

$left = Get-ServiceProcesses
if ($left.Count -gt 0) {
    Write-Output ("another instance is still starting (pid={0}); not spawning a second one" -f ($left.ProcessId -join ','))
    exit 1
}

if (Test-Path $Lock) {
    Remove-Item $Lock -Recurse -Force -ErrorAction SilentlyContinue
    Write-Output 'removed stale lock directory'
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$out = Join-Path $Logs ("superagent-$stamp.out.log")

# cwd matters: a relative stateDir would resolve against it, so the deployment passes an absolute one.
# of the working directory, so a different drive would split the state.
# Start-Process is avoided on purpose: it throws when the environment carries
# case-duplicate keys such as https_proxy and HTTPS_PROXY.
$cmdLine = 'cmd.exe /c ""' + $DshExe + '" --profile ' + $Profile + ' --no-open >> "' + $out + '" 2>&1"'
$si = ([wmiclass]'Win32_ProcessStartup').CreateInstance()
$si.ShowWindow = 0
$created = ([wmiclass]'Win32_Process').Create($cmdLine, $Repo, $si)
if ($null -eq $created -or $created.ReturnValue -ne 0) {
    Write-Output 'process creation failed'
    exit 1
}
$created.ProcessId | Out-File -Encoding ascii (Join-Path $State 'service.pid')

if ($NoWait) {
    Write-Output ("spawned pid={0}; log={1}" -f $created.ProcessId, $out)
    exit 0
}

$deadline = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    if ($null -ne (Get-State)) {
        Write-Output ("started; log={0}" -f $out)
        exit 0
    }
}
Write-Output ("startup health check timed out; inspect {0}" -f $out)
exit 1
