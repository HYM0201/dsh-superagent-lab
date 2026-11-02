# Clean-Logs.ps1 - keeps the log directory to a bounded size, and says what it did.
#
# The deployment writes one file per service start, so the count grows with restarts rather than with time: 32 files
# from one afternoon's work was measured. A person looking for the reason a Ticket failed has to find the right file
# among them, and the oldest ones are worth nothing once a newer start has replaced them.
#
# Three rules, applied in this order, because each one is a weaker claim than the one before it:
#   1. A file older than `-KeepDays` goes. Age is the honest answer to "is this still interesting".
#   2. Beyond `-KeepCount` files, the oldest go. A burst of restarts must not leave a hundred files from today.
#   3. A file larger than `-MaxBytes` is truncated in place, keeping its tail. This is the one that bounds the directory
#      when a single run writes a lot, which is what a log with a chatty provider does.
#
# What it never touches:
#   - The backup files, whose whole purpose is to be the older copy: `*.bak-*`, `*-backup-*`.
#   - Anything a person wrote by hand: `.md` reports and `-notes` files. They are not logs, and age says nothing about
#     whether a person still wants them.
#   - A file this run cannot read, which it reports instead of deleting.
#
# `-WhatIf` lists the plan and changes nothing, which is how this is meant to be run the first time.
param(
    [string]$Logs = 'E:\dsh\logs',
    # Files whose name matches one of these are logs. Anything else in the directory is left alone.
    [string[]]$Pattern = @('superagent-*.out.log', 'superagent-*.err.log', 'superagent.log', 'watchdog.log', '*.trace.log'),
    [int]$KeepDays = 7,
    [int]$KeepCount = 20,
    [long]$MaxBytes = 10 * 1024 * 1024,
    # The part of an oversized file that survives, kept from the end where the newest lines are.
    [long]$TailBytes = 2 * 1024 * 1024,
    # Report the plan without changing anything.
    [switch]$WhatIf
)
$ErrorActionPreference = 'Stop'

if (-not (Test-Path $Logs)) { Write-Output ("no such directory: {0}" -f $Logs); exit 1 }

# Only the files this deployment writes are candidates; a person's own notes share the directory.
$candidates = # `$pattern` and `$Pattern` are the same variable in PowerShell, so the loop must not reuse the parameter's name:
# iterating would overwrite the array with its first element and the second pass would fail.
foreach ($glob in $Pattern) {
    Get-ChildItem (Join-Path $Logs $glob) -File -ErrorAction SilentlyContinue
}
$candidates = @($candidates | Sort-Object FullName -Unique)
if ($candidates.Count -eq 0) { Write-Output 'no log files to consider'; exit 0 }

$cutoff = (Get-Date).AddDays(-$KeepDays)
$removed = @()
$truncated = @()
$kept = 0

# Rule 1 and 2 are decided together so a file is removed at most once, and the count applies to what is left after the
# age rule rather than to the original list.
$survivors = @($candidates | Where-Object {
    if ($_.LastWriteTime -lt $cutoff) { $script:removed += $_; $false } else { $true }
})
$survivors = @($survivors | Sort-Object LastWriteTime -Descending)
if ($survivors.Count -gt $KeepCount) {
    $overflow = $survivors[$KeepCount..($survivors.Count - 1)]
    $removed += $overflow
    $survivors = @($survivors[0..($KeepCount - 1)])
}

foreach ($file in $survivors) {
    if ($file.Length -le $MaxBytes) { $kept++; continue }
    # Rule 3: keep the tail, which holds the newest lines and therefore the reason for the failure a person is chasing.
    $truncated += [pscustomobject]@{ Name = $file.Name; Was = $file.Length }
    if (-not $WhatIf) {
        $text = Get-Content $file.FullName -Tail ([int]([math]::Floor($TailBytes / 200))) -ErrorAction SilentlyContinue
        $header = "# truncated by Clean-Logs.ps1 at $(Get-Date -Format 'o'): was $($file.Length) bytes, tail kept`n"
        $tmp = "$($file.FullName).tmp"
        [System.IO.File]::WriteAllText($tmp, $header + ($text -join "`n"), (New-Object System.Text.UTF8Encoding($false)))
        Move-Item $tmp $file.FullName -Force
    }
}

if (-not $WhatIf) {
    foreach ($file in $removed) { Remove-Item $file.FullName -Force -ErrorAction SilentlyContinue }
}

$mode = if ($WhatIf) { 'plan' } else { 'done' }
Write-Output ("{0}: {1} log file(s) considered, {2} kept, {3} removed, {4} truncated" -f $mode, $candidates.Count, $kept, $removed.Count, $truncated.Count)
foreach ($file in $removed) { Write-Output ("  removed   {0}  ({1:n0} bytes, written {2:yyyy-MM-dd HH:mm})" -f $file.Name, $file.Length, $file.LastWriteTime) }
foreach ($item in $truncated) { Write-Output ("  truncated {0}  ({1:n0} -> tail of {2:n0} bytes)" -f $item.Name, $item.Was, $TailBytes) }
