# watchdog.ps1 - replaces what the upstream hourly-check prompt asks an agent to do.
# Same rules: restart only on exit 1; report 2 and 3 without restarting; respect a manual stop.
#
# The state directory, the address, the log, and the scripts it calls are parameters, so a test can point them at its
# own scratch state and a deployment on another machine does not need to edit this file.
param(
    [string]$Ops = 'E:\dsh\ops',
    [string]$Log = 'E:\dsh\logs\watchdog.log',
    [string]$State = 'E:\dsh\state\superagent',
    [string]$Url = 'http://127.0.0.1:3082/orchestrator/api/state',
    [string]$Profile = 'superagent',
    # A start that a person did not ask for must honour the manual-stop marker; this script always does.
    [int]$TimeoutSec = 180
)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Log) | Out-Null

$stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
# The status check must read the same state and address this pass was given, or it answers about another deployment.
$statusArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Ops 'status.ps1'),
    '-State', $State, '-Url', $Url)
$raw = & powershell @statusArgs
$code = $LASTEXITCODE

if ($code -eq 0) { exit 0 }

if ($code -eq 2) {
    "$stamp exit=2 part error, no restart: $raw" | Out-File -Append -Encoding utf8 $Log
    exit 0
}

if ($code -eq 3) {
    "$stamp exit=3 awaiting setup, no restart: $raw" | Out-File -Append -Encoding utf8 $Log
    exit 0
}

if ($raw -match '"manually_stopped":\s*true') {
    "$stamp exit=1 but manually stopped, leaving it stopped" | Out-File -Append -Encoding utf8 $Log
    exit 0
}

"$stamp exit=1, restarting" | Out-File -Append -Encoding utf8 $Log
# The start it asks for is the automatic kind: it passes the same state, address, and profile, and it must respect the
# stop marker, which start-hidden.ps1 does on its own.
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Ops 'start-hidden.ps1') -State $State -Url $Url -Profile $Profile -TimeoutSec $TimeoutSec |
    Out-File -Append -Encoding utf8 $Log
exit 0
