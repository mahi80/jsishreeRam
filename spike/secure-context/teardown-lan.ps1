#Requires -RunAsAdministrator
# Reverses setup-lan.ps1 completely.
$ErrorActionPreference = 'Continue'
Get-NetFirewallRule -DisplayName 'Interview Copilot*' -ErrorAction SilentlyContinue |
    ForEach-Object { Write-Host "removing $($_.DisplayName)"; Remove-NetFirewallRule -Name $_.Name }
Set-NetConnectionProfile -InterfaceAlias 'Wi-Fi' -NetworkCategory Public
Write-Host "Wi-Fi back to Public, rules removed." -ForegroundColor Green
