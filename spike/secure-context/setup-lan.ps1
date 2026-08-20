#Requires -RunAsAdministrator
<#
  Opens this laptop to the phone on the LOCAL SUBNET ONLY.
  Two changes, both reversible - see teardown-lan.ps1.

    1. Wi-Fi network category Public -> Private.
       Windows blocks inbound on Public regardless of any rule you add, so a
       Private-scoped rule is inert until this flips. Private also turns on
       network discovery for this network.
    2. Two inbound TCP allow rules, scoped -Profile Private AND
       -RemoteAddress LocalSubnet, so nothing outside your /24 can reach them.
#>
$ErrorActionPreference = 'Stop'
$iface = 'Wi-Fi'
$ports = @{ 18443 = 'Interview Copilot HTTPS'; 18080 = 'Interview Copilot CA download' }

Write-Host "`n[1/3] Network category" -ForegroundColor Cyan
$profile = Get-NetConnectionProfile -InterfaceAlias $iface
Write-Host "      $($profile.Name): $($profile.NetworkCategory)"
if ($profile.NetworkCategory -eq 'Public') {
    Set-NetConnectionProfile -InterfaceAlias $iface -NetworkCategory Private
    Write-Host "      -> Private" -ForegroundColor Green
} else {
    Write-Host "      already non-Public, leaving alone" -ForegroundColor Green
}

Write-Host "`n[2/3] Firewall rules" -ForegroundColor Cyan
foreach ($port in $ports.Keys) {
    $name = $ports[$port]
    if (Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue) {
        Write-Host "      '$name' exists, skipping"
        continue
    }
    New-NetFirewallRule -DisplayName $name `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort $port `
        -Profile Private -RemoteAddress LocalSubnet | Out-Null
    Write-Host "      + $name (TCP $port, Private, LocalSubnet only)" -ForegroundColor Green
}

Write-Host "`n[3/3] Verify" -ForegroundColor Cyan
Get-NetConnectionProfile -InterfaceAlias $iface |
    Select-Object Name, NetworkCategory | Format-Table -AutoSize
Get-NetFirewallRule -DisplayName 'Interview Copilot*' |
    Select-Object DisplayName, Enabled, Profile, @{n='Port';e={($_ | Get-NetFirewallPortFilter).LocalPort}} |
    Format-Table -AutoSize
Write-Host "Done. Start the spike with:  npm start`n" -ForegroundColor Green
