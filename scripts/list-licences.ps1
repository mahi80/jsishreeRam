<#
.SYNOPSIS
  Show every licence you have issued - the customer ledger.

.DESCRIPTION
  Runs the List licences GitHub Action, downloads the CSV it produces, and
  prints it as a table. The admin token stays in GitHub secrets; you never
  handle it.

  Requires the GitHub CLI, signed in once with  gh auth login.

.PARAMETER Status
  Show only one status: active, unused, expired or revoked. Default: all.

.PARAMETER SaveAs
  Also keep a copy of the CSV at this path. Without it the download is deleted
  after printing - these are live licence keys, not a report.

.EXAMPLE
  .\scripts\list-licences.ps1

.EXAMPLE
  .\scripts\list-licences.ps1 -Status active -SaveAs .\licences.csv
#>
[CmdletBinding()]
param(
    [ValidateSet('all', 'active', 'unused', 'expired', 'revoked')]
    [string]$Status = 'all',

    [string]$SaveAs = '',
    [string]$Repo = 'mahi80/jsishreeRam',
    [int]$TimeoutSeconds = 300
)

$ErrorActionPreference = 'Stop'

function Fail($message) {
    Write-Host ''
    Write-Host "FAILED: $message" -ForegroundColor Red
    exit 1
}

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
    Fail 'The GitHub CLI (gh) is not installed or not on PATH. See https://cli.github.com'
}
gh auth status 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { Fail 'Not signed in to GitHub. Run:  gh auth login' }

# Dispatching does not return a run id, so the new run is spotted by diffing
# the run list either side of the dispatch.
$before = @()
$raw = gh run list --repo $Repo --workflow=list-licences.yml --limit 20 --json databaseId -q '.[].databaseId' 2>$null
if ($LASTEXITCODE -eq 0 -and $raw) { $before = @($raw -split "`n" | Where-Object { $_ }) }

Write-Host "Fetching the ledger (filter: $Status)..." -ForegroundColor Cyan
gh workflow run list-licences.yml --repo $Repo -f status="$Status"
if ($LASTEXITCODE -ne 0) { Fail 'Could not dispatch the List licences workflow.' }

$runId = $null
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 3
    $now = gh run list --repo $Repo --workflow=list-licences.yml --limit 20 --json databaseId -q '.[].databaseId' 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $now) { continue }
    $fresh = @($now -split "`n" | Where-Object { $_ -and ($before -notcontains $_) })
    if ($fresh.Count -gt 0) { $runId = $fresh[0]; break }
}
if (-not $runId) { Fail "The run did not appear within $TimeoutSeconds seconds. Check the Actions tab." }

gh run watch $runId --repo $Repo --exit-status --interval 5 | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "The run failed. See: https://github.com/$Repo/actions/runs/$runId" }

$tmp = Join-Path $env:TEMP ("lic-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    gh run download $runId --repo $Repo -n licences --dir $tmp
    if ($LASTEXITCODE -ne 0) { Fail 'Could not download the licences artifact.' }

    $csv = Join-Path $tmp 'licences.csv'
    if (-not (Test-Path $csv)) { Fail 'No licences.csv in the artifact.' }

    $rows = Import-Csv $csv
    Write-Host ''
    if (-not $rows) {
        Write-Host '  No licences match that filter.' -ForegroundColor Yellow
    } else {
        $rows | Format-Table licenseKey, note, plan, status, activated, expires -AutoSize
        Write-Host ''
        $rows | Group-Object status | ForEach-Object {
            Write-Host ("  {0,-8} {1}" -f $_.Name, $_.Count)
        }
        Write-Host ("  {0,-8} {1}" -f 'TOTAL', $rows.Count) -ForegroundColor Cyan
    }
    Write-Host ''

    if ($SaveAs) {
        Copy-Item $csv $SaveAs -Force
        Write-Host "  Saved to $SaveAs" -ForegroundColor Green
        Write-Host '  That file contains live licence keys - keep it off shared drives.' -ForegroundColor DarkGray
        Write-Host ''
    }
}
finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
