# Test-CleanLogs.ps1 - proves the rotation rules against a scratch directory, without touching the real logs.
#
# Each case states a rule the script claims to follow and the outcome that proves it. A rule that only holds for the
# deployment's current files is not a rule: the cases build their own directory, so a change in this script fails here
# rather than silently deleting something a person wanted.
param([string]$Script = (Join-Path $PSScriptRoot 'clean-logs.ps1'))
$ErrorActionPreference = 'Stop'
$failures = 0

function Case([string]$name, [scriptblock]$body) {
    try { & $body; Write-Output ("  PASS  {0}" -f $name) }
    catch { $script:failures++; Write-Output ("  FAIL  {0}: {1}" -f $name, $_.Exception.Message) }
}

function NewScratch {
    $dir = Join-Path ([System.IO.Path]::GetTempPath()) ("clean-logs-test-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Path $dir | Out-Null
    return $dir
}
function Touch([string]$dir, [string]$name, [int]$bytes, [datetime]$when) {
    $path = Join-Path $dir $name
    [System.IO.File]::WriteAllText($path, ('x' * $bytes), (New-Object System.Text.UTF8Encoding($false)))
    (Get-Item $path).LastWriteTime = $when
    return $path
}
function Run([string]$dir, [hashtable]$extra = @{}) {
    $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $Script, '-Logs', "`"$dir`"")
    foreach ($pair in $extra.GetEnumerator()) { $argv += "-$($pair.Key)"; $argv += "$($pair.Value)" }
    $out = & powershell @argv 2>&1
    $text = ($out | ForEach-Object { "$_" }) -join "`n"
    # A switch passed as `-WhatIf $true` reaches the script as an extra argument, so only real switches are passed;
    # callers that want it set pass the key without a value and it lands as a bare `-WhatIf`.
    if ($LASTEXITCODE -ne 0) { throw "clean-logs exited $LASTEXITCODE`: $text" }
    return $text
}

Case 'removes a log older than the age rule and keeps a recent one' {
    $dir = NewScratch
    Touch $dir 'superagent-old.out.log' 100 ((Get-Date).AddDays(-30)) | Out-Null
    $recent = Touch $dir 'superagent-new.out.log' 100 (Get-Date)
    Run $dir | Out-Null
    if (Test-Path (Join-Path $dir 'superagent-old.out.log')) { throw 'the old log survived' }
    if (-not (Test-Path $recent)) { throw 'the recent log was removed' }
    Remove-Item $dir -Recurse -Force
}

Case 'keeps no more than the count, oldest first' {
    $dir = NewScratch
    for ($i = 0; $i -lt 12; $i++) { Touch $dir ("superagent-{0:d2}.out.log" -f $i) 50 (Get-Date).AddHours(-$i) | Out-Null }
    Run $dir @{ KeepCount = 5; KeepDays = 999 } | Out-Null
    $left = @(Get-ChildItem $dir -File).Count
    # The five newest are 00 through 04, because each was written an hour later than the next.
    if ($left -ne 5) { throw "expected 5 files, found $left" }
    foreach ($i in 5..11) { if (Test-Path (Join-Path $dir ("superagent-{0:d2}.out.log" -f $i))) { throw "file $i should have gone" } }
    Remove-Item $dir -Recurse -Force
}

Case 'never touches a backup, a report, or a note' {
    $dir = NewScratch
    $keep = @('settings-backup-before-eval.json', 'report-20261102.md', 'my-notes.txt', 'profile.bak-20260101')
    foreach ($name in $keep) { Touch $dir $name 100 ((Get-Date).AddDays(-90)) | Out-Null }
    Run $dir @{ KeepDays = 1; KeepCount = 2 } | Out-Null
    foreach ($name in $keep) { if (-not (Test-Path (Join-Path $dir $name))) { throw "$name was removed, and it is not a log" } }
    Remove-Item $dir -Recurse -Force
}

Case 'truncates an oversized log to its tail and keeps the newest lines' {
    $dir = NewScratch
    $path = Join-Path $dir 'watchdog.log'
    $lines = @(1..2000 | ForEach-Object { "line $_" })
    [System.IO.File]::WriteAllText($path, ($lines -join "`n"), (New-Object System.Text.UTF8Encoding($false)))
    Run $dir @{ MaxBytes = 1000; TailBytes = 400; KeepDays = 999; KeepCount = 999 } | Out-Null
    if ((Get-Item $path).Length -ge 12000) { throw 'the oversized log was not truncated' }
    $text = Get-Content $path -Raw
    if ($text -notmatch 'line 2000') { throw 'the tail lost the newest line' }
    Remove-Item $dir -Recurse -Force
}

Case 'reports a plan and changes nothing under -WhatIf' {
    $dir = NewScratch
    $old = Touch $dir 'superagent-old.out.log' 100 ((Get-Date).AddDays(-30))
    $out = Run $dir @{ WhatIf = $null }
    if ($out -notmatch '^plan:') { throw 'the plan was not reported' }
    if (-not (Test-Path $old)) { throw '-WhatIf deleted a file' }
    Remove-Item $dir -Recurse -Force
}

Write-Output ("{0} failure(s)" -f $failures)
exit ([int]($failures -gt 0))
