# stop.ps1 - replaces upstream scripts/dsh-superagent stop
# Upstream never force-kills; Windows has no portable SIGINT delivery, so this
# writes the manual-stop marker, asks the executor to pause, then terminates the
# process and reports if it does not exit in time.
#
# Paths, the address, and the wait are parameters so a test can point them at its own scratch state.
param(
    [string]$State = 'E:\dsh\state\superagent',
    [string]$Url = 'http://127.0.0.1:3082/orchestrator/api/executor/pause',
    # How long the process may take to exit after the pause request before this reports a failure.
    [int]$TimeoutSec = 30,
    [string]$Profile = 'superagent'
)
$ErrorActionPreference = 'Stop'

New-Item -ItemType Directory -Force -Path $State | Out-Null
(Get-Date -Format 'o') | Out-File -Encoding utf8 (Join-Path $State 'manually-stopped')

try {
    Invoke-RestMethod -Uri $Url -Method Post -ContentType 'application/json' -TimeoutSec 5 `
        -Headers @{ 'x-orchestrator-request' = '1' } -Body '{"paused":true}' | Out-Null
} catch {
    Write-Output 'executor pause not accepted (service may already be down)'
}

Start-Sleep -Seconds 2

$procs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -match ('--profile\s+' + [regex]::Escape($Profile) + '\s') })

if ($procs.Count -eq 0) {
    Write-Output 'not running; intentional stop marker written'
    exit 0
}

foreach ($p in $procs) {
    try { Stop-Process -Id $p.ProcessId -ErrorAction Stop } catch { }
}

$deadline = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 1
    $left = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object { $_.CommandLine -match ('--profile\s+' + [regex]::Escape($Profile) + '\s') })
    if ($left.Count -eq 0) {
        Remove-Item (Join-Path $State 'service.pid') -ErrorAction SilentlyContinue
        Write-Output 'stopped'
        exit 0
    }
}

Write-Output 'shutdown timed out; check status.ps1'
exit 1
