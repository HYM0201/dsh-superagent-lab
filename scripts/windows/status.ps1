# status.ps1 - replaces upstream scripts/dsh-superagent status
# Exit codes mirror upstream semantics:
#   0 running normally
#   1 not running / duplicated / unreachable / runtime error (restart may fix)
#   2 running, but a part such as a Source reports an error (restart will not fix)
#   3 running and waiting for setup (restart will not fix)
#
# The state directory and the management API address are parameters so a test can point them at its own scratch state;
# the `ops` entry passes the deployment's values.
param(
    [string]$State = 'E:\dsh\state\superagent',
    [string]$Url = 'http://127.0.0.1:3082/orchestrator/api/state',
    # Which profile's service process this report is about, so a test can look for its own instead of the deployment's.
    [string]$Profile = 'superagent'
)
$ErrorActionPreference = 'Stop'
$Marker = Join-Path $State 'manually-stopped'

$result = [ordered]@{
    pids             = @()
    url              = $Url
    manually_stopped = (Test-Path $Marker)
    health           = $null
    errors           = $null
    setup            = $null
    models           = $null
}

$procs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -match ('--profile\s+' + [regex]::Escape($Profile) + '\s') })
$result.pids = @($procs | ForEach-Object { $_.ProcessId })

$state = $null
try {
    $state = Invoke-RestMethod -Uri $Url -Headers @{ 'x-orchestrator-request' = '1' } -TimeoutSec 3
} catch {
    $state = $null
}

if ($null -ne $state) {
    $health = [ordered]@{}
    $errors = [ordered]@{}
    foreach ($name in $state.health.PSObject.Properties.Name) {
        $entry = $state.health.$name
        $health[$name] = $entry.state
        if ($entry.state -eq 'error') { $errors[$name] = [string]$entry.detail }
    }
    $result.health = $health
    $result.errors = $errors
    if ($null -ne $state.setup -and $null -ne $state.setup.problem) {
        $result.setup = [string]$state.setup.problem.detail
    }
    # The model layer, which neither the process list nor a route's answer can show.
    if ($null -ne $state.models) { $result.models = [string]$state.models.state }
}

$result | ConvertTo-Json -Depth 6

$code = 0
if ($result.pids.Count -ne 1 -or $null -eq $state) {
    $code = 1
} elseif (@('ready', 'paused') -notcontains $state.health.runtime.state) {
    $code = 1
} elseif ($null -ne $result.setup) {
    $code = 3
} else {
    $partErrors = @($result.errors.Keys | Where-Object { $_ -ne 'runtime' })
    if ($partErrors.Count -gt 0) { $code = 2 }
    # A model the deployment named that this host cannot offer leaves a working route and a service that cannot assess
    # or execute; like a part error, a restart does not fix it, so it is exit 2 rather than 1.
    elseif ($state.models -and $state.models.state -eq 'broken') { $code = 2 }
}

exit $code

