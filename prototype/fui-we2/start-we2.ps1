<#
.SYNOPSIS
  Launch MOSS 550W WE2 FUI standalone console proxy (compatible with PowerShell 5.1 and 7+).
.PARAMETER Port
  Local listen port for dev_proxy.py (default: 18550).
.PARAMETER Backend
  MOSS 550W backend base URL (default: http://127.0.0.1:18221).
#>
[CmdletBinding()]
param(
  [int]$Port = 18550,
  [string]$Backend = "http://127.0.0.1:18221"
)

$ErrorActionPreference = "Stop"
$env:PYTHONUTF8 = "1"

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProtoDir = Split-Path -Parent $RootDir
$ProxyScript = Join-Path $RootDir "dev_proxy.py"

$VenvPython = Join-Path $ProtoDir ".venv\Scripts\python.exe"
if (Test-Path -LiteralPath $VenvPython) {
  $PythonExe = $VenvPython
} else {
  $PyCmd = Get-Command python -ErrorAction SilentlyContinue
  if (-not $PyCmd) {
    Write-Host "[ERR] Python not found. Expected $VenvPython or 'python' in PATH." -ForegroundColor Red
    exit 1
  }
  $PythonExe = $PyCmd.Source
}

$BackendClean = $Backend.TrimEnd("/")
$HealthUrl = "$BackendClean/api/health"
$BackendOnline = $false

try {
  $req = [System.Net.HttpWebRequest]::Create($HealthUrl)
  $req.Method = "GET"
  $req.Timeout = 2000
  $req.ReadWriteTimeout = 2000
  $resp = $req.GetResponse()
  try {
    if ([int]$resp.StatusCode -eq 200) {
      $BackendOnline = $true
    }
  } finally {
    $resp.Close()
  }
} catch {
  $BackendOnline = $false
}

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  MOSS 550W // WANDERING EARTH II FUI CONSOLE PROXY" -ForegroundColor White
Write-Host "============================================================" -ForegroundColor Cyan

if ($BackendOnline) {
  Write-Host "[OK]   MOSS backend reachable : $BackendClean" -ForegroundColor Green
  Write-Host "[OPEN] Console (Live)         : http://127.0.0.1:$Port/" -ForegroundColor White
  Write-Host "[OPEN] Tactical Wall (16:9)   : http://127.0.0.1:$Port/wall" -ForegroundColor White
} else {
  Write-Host "[WARN] MOSS backend offline   : $BackendClean" -ForegroundColor Yellow
  Write-Host "       - Option A (Live)      : Start serve.py on $BackendClean first." -ForegroundColor Gray
  Write-Host "       - Option B (Rehearsal) : Open http://127.0.0.1:$Port/?sim=1" -ForegroundColor Cyan
  Write-Host "         Beats                : ?beat=nominal|listening|thinking|speaking|degraded|critical" -ForegroundColor Gray
  Write-Host "[OPEN] Tactical Wall (Sim)    : http://127.0.0.1:$Port/wall?sim=1" -ForegroundColor White
}

Write-Host "[RUN]  $PythonExe $ProxyScript --port $Port --backend $BackendClean" -ForegroundColor DarkGray
& $PythonExe $ProxyScript --port $Port --backend $BackendClean
exit $LASTEXITCODE
