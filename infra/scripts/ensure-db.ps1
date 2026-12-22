<#
.SYNOPSIS
  Idempotently ensures Docker Desktop (WSL2 engine) and the NEXUS PostgreSQL 17
  container (nexus-postgres) are running and healthy without destroying data.

.DESCRIPTION
  1. Verifies Docker Engine connectivity (`docker info`).
  2. If Docker Engine is not responding, starts Docker Desktop cleanly via CLI
     or the installed executable and waits up to -DockerTimeoutSeconds.
  3. Starts or reuses the existing `postgres` service in infra/docker-compose.yml
     with the persistent `nexus_pgdata` named volume.
  4. Waits for `nexus-postgres` healthcheck / `pg_isready` up to -DbTimeoutSeconds.
  Never invokes destructive volume/system commands (`down -v`, `volume rm`, `prune`).

.PARAMETER DockerTimeoutSeconds
  Maximum seconds to wait for Docker Engine readiness (default: 120).

.PARAMETER DbTimeoutSeconds
  Maximum seconds to wait for PostgreSQL healthcheck readiness (default: 60).
#>
[CmdletBinding()]
param(
  [ValidateRange(10, 600)]
  [int]$DockerTimeoutSeconds = 120,

  [ValidateRange(10, 300)]
  [int]$DbTimeoutSeconds = 60
)

$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$composeFile = Join-Path $repoRoot "infra\docker-compose.yml"
$dbScript = Join-Path $repoRoot "infra\scripts\db.mjs"

if (-not (Test-Path -LiteralPath $composeFile)) {
  throw "Compose file not found at $composeFile"
}
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  throw "Docker CLI ('docker') was not found on PATH."
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Node.js ('node') was not found on PATH."
}

function Test-DockerEngineReady {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $null = & docker info --format '{{.ServerVersion}}' 2>&1
    return ($LASTEXITCODE -eq 0)
  } finally {
    $ErrorActionPreference = $prevPref
  }
}

function Invoke-QuietNative([scriptblock]$Command) {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $null = & $Command 2>&1
    return ($LASTEXITCODE -eq 0)
  } finally {
    $ErrorActionPreference = $prevPref
  }
}

Write-Host "[nexus:ensure-db] Checking Docker Engine status..."
if (-not (Test-DockerEngineReady)) {
  Write-Host "[nexus:ensure-db] Docker Engine is not responding. Starting Docker Desktop..."

  $backendProc = Get-Process -Name "com.docker.backend" -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $backendProc) {
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      & docker desktop start --timeout $DockerTimeoutSeconds
      $startedViaCli = ($LASTEXITCODE -eq 0)
    } finally {
      $ErrorActionPreference = $prevPref
    }

    if (-not $startedViaCli) {
      $dockerDesktopExe = Join-Path $env:ProgramFiles "Docker\Docker\Docker Desktop.exe"
      if (-not (Test-Path -LiteralPath $dockerDesktopExe)) {
        throw "Docker Desktop executable not found at '$dockerDesktopExe'. Start Docker Desktop manually."
      }
      Write-Host "[nexus:ensure-db] Launching Docker Desktop executable..."
      Start-Process -FilePath $dockerDesktopExe -WindowStyle Minimized | Out-Null
    }
  }

  $deadline = (Get-Date).AddSeconds($DockerTimeoutSeconds)
  while (-not (Test-DockerEngineReady)) {
    if ((Get-Date) -ge $deadline) {
      throw "Timed out after ${DockerTimeoutSeconds}s waiting for Docker Engine to become ready."
    }
    Start-Sleep -Seconds 3
  }
}

$serverVersion = (& docker info --format '{{.ServerVersion}}').Trim()
Write-Host "[nexus:ensure-db] Docker Engine ready (Server $serverVersion)."

Write-Host "[nexus:ensure-db] Starting/reusing NEXUS PostgreSQL 17 service..."
Push-Location $repoRoot
try {
  & node $dbScript up
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to start PostgreSQL service via infra/scripts/db.mjs up (exit $LASTEXITCODE)."
  }

  $dbDeadline = (Get-Date).AddSeconds($DbTimeoutSeconds)
  $healthy = $false
  while (-not $healthy) {
    if (Invoke-QuietNative { & node $dbScript health }) {
      $healthy = $true
      break
    }
    if ((Get-Date) -ge $dbDeadline) {
      throw "Timed out after ${DbTimeoutSeconds}s waiting for nexus-postgres health check."
    }
    Start-Sleep -Seconds 2
  }
  & node $dbScript health
} finally {
  Pop-Location
}

$restartPolicy = (& docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' nexus-postgres 2>$null).Trim()
$containerHealth = (& docker inspect -f '{{.State.Health.Status}}' nexus-postgres 2>$null).Trim()
$volumeExists = (& docker volume ls -q --filter 'name=^nexus_pgdata$' 2>$null).Trim()

Write-Host "[nexus:ensure-db] READY | container=nexus-postgres | health=$containerHealth | restart=$restartPolicy | volume=$volumeExists"
