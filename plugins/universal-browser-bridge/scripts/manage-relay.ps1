param(
    [ValidateSet("start", "stop", "status", "restart")]
    [string]$Action = "status"
)

$ErrorActionPreference = "Stop"

$BridgeRoot = Split-Path -Parent $PSScriptRoot
$RelayScript = Join-Path $BridgeRoot "src\relay-daemon.mjs"
$HealthUrl = "http://127.0.0.1:18998/health"
$ShutdownUrl = "http://127.0.0.1:18998/shutdown"
$PidFile = Join-Path $env:TEMP "universal-browser-bridge\relay-18999.pid"

function Get-RelayHealth {
    try {
        return Invoke-RestMethod -Uri $HealthUrl -Method Get -TimeoutSec 2
    } catch {
        return $null
    }
}

function Start-RelayDaemon {
    $existing = Get-RelayHealth
    if ($existing -and $existing.status -eq 'online') {
        Write-Host "[Relay] Already running (PID=$($existing.pid), extension_connected=$($existing.extension_connected), profiles_count=$($existing.profiles_count))"
        return
    }

    $nodeCmd = (Get-Command node -ErrorAction Stop).Source
    $proc = Start-Process -FilePath $nodeCmd -ArgumentList "`"$RelayScript`"" -WindowStyle Hidden -PassThru
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 200
        $health = Get-RelayHealth
        if ($health -and $health.status -eq 'online') {
            Write-Host "[Relay] Started (PID=$($health.pid), ws=ws://127.0.0.1:18999, http=http://127.0.0.1:18998)"
            return
        }
    }
    throw "Relay daemon failed to pass healthcheck after starting (spawned PID=$($proc.Id))."
}

function Stop-RelayDaemon {
    try {
        $res = Invoke-RestMethod -Uri $ShutdownUrl -Method Post -TimeoutSec 2
        if ($res.success -or $res.ok) {
            Start-Sleep -Milliseconds 300
            Write-Host "[Relay] Graceful shutdown sent."
            return
        }
    } catch {
        # Fallback to PID file if HTTP endpoint is unreachable
    }

    if (Test-Path $PidFile) {
        $pidVal = (Get-Content $PidFile -Raw).Trim()
        if ($pidVal -match '^\d+$') {
            $p = Get-Process -Id ([int]$pidVal) -ErrorAction SilentlyContinue
            if ($p) {
                Stop-Process -Id $p.Id -Force
                Write-Host "[Relay] Stopped process PID=$($p.Id)."
                return
            }
        }
    }

    Write-Host "[Relay] Not running."
}

switch ($Action) {
    "start" {
        Start-RelayDaemon
    }
    "stop" {
        Stop-RelayDaemon
    }
    "restart" {
        Stop-RelayDaemon
        Start-Sleep -Milliseconds 300
        Start-RelayDaemon
    }
    "status" {
        $health = Get-RelayHealth
        if ($health -and $health.status -eq 'online') {
            $health | ConvertTo-Json -Depth 4
        } else {
            Write-Host '{"status":"offline","running":false}'
        }
    }
}
