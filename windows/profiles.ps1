$ErrorActionPreference = 'Stop'
while ($true) {
    try {
        $allowed = @(foreach ($profile in Get-NetConnectionProfile) {
            if ($profile.NetworkCategory -eq 'Private') {
                Get-NetIPAddress -InterfaceIndex $profile.InterfaceIndex -AddressFamily IPv4 |
                    Where-Object AddressState -eq 'Preferred' | Select-Object -ExpandProperty IPAddress
            }
        })
        [Console]::WriteLine((ConvertTo-Json -InputObject $allowed -Compress))
    } catch { [Console]::WriteLine('[]') }
    Start-Sleep -Seconds 1
}
