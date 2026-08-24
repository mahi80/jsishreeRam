<#
.SYNOPSIS
  Mint a JaiShreeRam licence key for a customer and print it.

.DESCRIPTION
  The "sell a licence" button. Dispatches the Mint licence GitHub Action, waits
  for it, downloads the key artifact, prints the key, and deletes the local
  copy. Replaces the four-step gh dance, whose awkward part was that dispatching
  a workflow does not tell you the run id you then need to download from.

  Requires the GitHub CLI, authenticated as someone with access to the private
  repo: run  gh auth login  once.

.PARAMETER Note
  Who the key is for - customer name or email. Recorded against the key.

.PARAMETER Plan
  Plan label stored with the key. Default: standard.

.PARAMETER ExpDays
  Licence term in days, counted from FIRST ACTIVATION, not from minting.
  0 means perpetual. Default: 365.

.PARAMETER MachineId
  Optionally lock the key to one machine now. Leave blank (the default) and it
  locks itself to the first machine that activates it, which is what you want
  for a normal sale.

.EXAMPLE
  .\scripts\mint-licence.ps1 -Note "asha@example.com"

.EXAMPLE
  .\scripts\mint-licence.ps1 -Note "Ravi K - paid 2026-08-24" -ExpDays 365
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$Note,

    [string]$Plan = 'standard',
    [int]$ExpDays = 365,
    [string]$MachineId = '',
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

# Remember the runs that already exist. Dispatching does not return a run id,
# so the new run has to be spotted by comparing against this.
$before = @()
$raw = gh run list --repo $Repo --workflow=mint-license.yml --limit 20 --json databaseId -q '.[].databaseId' 2>$null
if ($LASTEXITCODE -eq 0 -and $raw) { $before = @($raw -split "`n" | Where-Object { $_ }) }

Write-Host "Minting a licence for: $Note" -ForegroundColor Cyan
gh workflow run mint-license.yml --repo $Repo `
    -f note="$Note" -f plan="$Plan" -f expDays="$ExpDays" -f machineId="$MachineId"
if ($LASTEXITCODE -ne 0) { Fail 'Could not dispatch the Mint licence workflow.' }

# Wait for the new run to appear, then for it to finish.
$runId = $null
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 3
    $now = gh run list --repo $Repo --workflow=mint-license.yml --limit 20 --json databaseId -q '.[].databaseId' 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $now) { continue }
    $fresh = @($now -split "`n" | Where-Object { $_ -and ($before -notcontains $_) })
    if ($fresh.Count -gt 0) { $runId = $fresh[0]; break }
}
if (-not $runId) { Fail "The run did not appear within $TimeoutSeconds seconds. Check the Actions tab." }

Write-Host "Run $runId started - waiting for it to finish..." -ForegroundColor Cyan
gh run watch $runId --repo $Repo --exit-status --interval 5 | Out-Null
if ($LASTEXITCODE -ne 0) {
    Fail "The mint run failed. See: https://github.com/$Repo/actions/runs/$runId"
}

# Download into a throwaway directory and remove it again - the key is a
# credential and does not belong in the repo or in Downloads.
$tmp = Join-Path $env:TEMP ("mint-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    gh run download $runId --repo $Repo -n licence-key --dir $tmp
    if ($LASTEXITCODE -ne 0) { Fail 'Could not download the licence-key artifact.' }

    $keyFile = Join-Path $tmp 'licence-key.txt'
    if (-not (Test-Path $keyFile)) { Fail "No licence-key.txt in the artifact." }
    $key = (Get-Content $keyFile -Raw).Trim()
    if (-not $key) { Fail 'The artifact was empty.' }

    Write-Host ''
    Write-Host '  Licence key' -ForegroundColor Green
    Write-Host "  $key" -ForegroundColor Green
    Write-Host ''
    Write-Host "  For        : $Note"
    Write-Host "  Plan       : $Plan"
    if ($ExpDays -eq 0) {
        Write-Host '  Term       : perpetual'
    } else {
        Write-Host "  Term       : $ExpDays days from first activation"
    }
    if ($MachineId) {
        Write-Host "  Locked to  : $MachineId"
    } else {
        Write-Host '  Locked to  : the first machine that activates it'
    }
    Write-Host "  Run        : https://github.com/$Repo/actions/runs/$runId"
    Write-Host ''
    Write-Host '  Send the key to the customer. To cancel it later, run the' -ForegroundColor DarkGray
    Write-Host '  "Revoke licence" workflow with this key.' -ForegroundColor DarkGray
    Write-Host ''
}
finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
