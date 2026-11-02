# watchdog-loop.ps1 - resident supervisor, replaces the upstream hourly check.
# Runs forever, one pass every few minutes, spawning nothing but status checks.
# Rules match upstream: restart only on exit 1; report 2 and 3 without restarting;
# respect a manual stop marker.
#
# Every path, address, and interval is a parameter, so a test can drive one pass against its own scratch state and a
# deployment on another machine does not need to edit this file.
param(
    [string]$Ops = 'E:\dsh\ops',
    [string]$Log = 'E:\dsh\logs\watchdog.log',
    [string]$State = 'E:\dsh\state\superagent',
    [string]$Url = 'http://127.0.0.1:3082/orchestrator/api/state',
    [string]$Profile = 'superagent',
    # Seconds between passes. A test passes 1 to see one; a deployment keeps ten minutes.
    [int]$Interval = 600,
    # How long one start attempt may take before this records the failure.
    [int]$TimeoutSec = 180,
    # Run exactly one pass and exit, which is what a test does and what an external scheduler may prefer.
    [switch]$Once
)
$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Log) | Out-Null

function Write-Log([string]$text) {
    $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    "$stamp $text" | Out-File -Append -Encoding utf8 $Log
}

# The status and start this loop calls must read and write the same state, address, and profile it was given, or the
# loop would supervise a different deployment than the one it was pointed at.
$statusArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Ops 'status.ps1'),
    '-State', $State, '-Url', $Url, '-Profile', $Profile)
$startArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Ops 'start-hidden.ps1'),
    '-State', $State, '-Url', $Url, '-Profile', $Profile, '-TimeoutSec', $TimeoutSec)

Write-Log 'watchdog-loop started'

do {
    try {
        $raw  = & powershell @statusArgs
        $code = $LASTEXITCODE

        if ($code -eq 0) {
            # healthy: stay silent
        } elseif ($code -eq 2) {
            # Two different fixes read as exit 2: a Source reporting an error, and a named model this host cannot
            # offer. The log says which, because a restart helps neither and an operator must open the panel.
            $text = $raw -join ' '
            if ($text -match '"models":\s*"broken"') {
                Write-Log "exit=2 a named model is unavailable, no restart: $text"
            } else {
                Write-Log "exit=2 part error, no restart: $text"
            }
        } elseif ($code -eq 3) {
            Write-Log "exit=3 awaiting setup, no restart: $($raw -join ' ')"
        } elseif (($raw -join ' ') -match '"manually_stopped":\s*true') {
            Write-Log 'exit=1 but manually stopped, leaving it stopped'
        } else {
            Write-Log 'exit=1, restarting'
            $startOut = & powershell @startArgs
            Write-Log "start result: $($startOut -join ' ')"
        }
    } catch {
        Write-Log "watchdog error: $_"
    }
    if ($Once) { break }
    Start-Sleep -Seconds $Interval
} while ($true)
