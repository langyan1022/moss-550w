[CmdletBinding()]
param(
    [switch]$Stop,
    [switch]$Open,
    [ValidatePattern('^http://(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$')] [string]$MemoryUrl,
    [ValidateSet('auto', 'cuda', 'vulkan', 'cpu')] [string]$QwenBackend = 'auto',
    [ValidatePattern('^Vulkan[0-9]+$')] [string]$VulkanDevice,
    [switch]$AllowCpu
)

$ErrorActionPreference = 'Stop'
chcp 65001 > $null
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUNBUFFERED = '1'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new()
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
$OutputEncoding = [System.Text.UTF8Encoding]::new()
$appDir = Join-Path $PSScriptRoot 'prototype'
$python = Join-Path $appDir '.venv/Scripts/python.exe'
$instance = Join-Path $appDir 'data/instance.json'
$port = 18221
$url = "http://127.0.0.1:$port"

function Invoke-ChatRequest {
    param([string]$Path, [string]$Token, [string]$Body)

    $request = [System.Net.HttpWebRequest]::Create("$url$Path")
    $request.Proxy = $null
    $request.AllowAutoRedirect = $false
    $request.Timeout = 3000
    $request.ReadWriteTimeout = 2000
    try {
        if ($Token) { $request.Headers.Add('X-MOSS-Instance-Token', $Token) }
        if ($PSBoundParameters.ContainsKey('Body')) {
            $request.Method = 'POST'
            $request.ContentType = 'application/json'
            $bytes = [System.Text.Encoding]::UTF8.GetBytes($Body)
            $request.ContentLength = $bytes.Length
            $stream = $request.GetRequestStream()
            try { $stream.Write($bytes, 0, $bytes.Length) }
            finally { $stream.Dispose() }
        }
        $response = $request.GetResponse()
    }
    catch {
        $failure = $_.Exception
        while ($failure -and $failure -isnot [System.Net.WebException]) {
            $failure = $failure.InnerException
        }
        if ($failure -and $failure.Status -eq [System.Net.WebExceptionStatus]::ConnectFailure) { return $null }
        $transportError = $_.Exception
        while ($transportError -and $transportError -isnot [System.Net.Sockets.SocketException]) {
            $transportError = $transportError.InnerException
        }
        if ($transportError -and $transportError.SocketErrorCode -eq [System.Net.Sockets.SocketError]::ConnectionRefused) {
            return $null
        }
        if (-not $failure -or -not $failure.Response) { throw 'Could not reach MOSS on loopback.' }
        $response = $failure.Response
    }
    try {
        $status = [int]$response.StatusCode
        $data = $null
        if ($status -eq 200) {
            $reader = [System.IO.StreamReader]::new($response.GetResponseStream(), [System.Text.Encoding]::UTF8)
            try { $data = $reader.ReadToEnd() | ConvertFrom-Json -ErrorAction Stop }
            catch { throw 'Unexpected response from port 18221.' }
            finally { $reader.Dispose() }
        }
        [pscustomobject]@{Status = $status; Data = $data}
    }
    finally { $response.Dispose() }
}

function Get-ChatInstance {
    try { $owner = Get-Content -Raw -Encoding UTF8 -LiteralPath $instance | ConvertFrom-Json -ErrorAction Stop }
    catch { return $null }
    if (($owner.port -is [int] -or $owner.port -is [long]) -and $owner.port -eq $port -and
        ($owner.pid -is [int] -or $owner.pid -is [long]) -and $owner.pid -gt 0 -and $owner.pid -le [int]::MaxValue -and
        $owner.token -is [string] -and -not [string]::IsNullOrWhiteSpace($owner.token)) {
        return $owner
    }
    return $null
}

function Test-ChatLauncher {
    param([int]$OwnerProcessId, [int]$LauncherProcessId)

    if ($OwnerProcessId -eq $LauncherProcessId) { return $true }
    # The Windows venv executable may redirect to a child Python process.
    try {
        $process = Get-CimInstance Win32_Process -Filter "ProcessId=$OwnerProcessId" -ErrorAction Stop
        return $null -ne $process -and $process.ParentProcessId -eq $LauncherProcessId
    }
    catch { return $false }
}

function Get-ChatHealth {
    param([int]$LauncherProcessId = 0, [switch]$RequireAuthentication)

    $owner = Get-ChatInstance
    if ($RequireAuthentication -and -not $owner) { return $null }
    if ($LauncherProcessId -and (-not $owner -or
        -not (Test-ChatLauncher -OwnerProcessId $owner.pid -LauncherProcessId $LauncherProcessId))) {
        return $null
    }
    if ($owner) {
        $response = Invoke-ChatRequest -Path '/api/health/diagnostics' -Token $owner.token
        if ($null -eq $response) { return $null }
        if ($response.Status -eq 200) {
            $health = $response.Data
            if ($null -eq $health -or $health.ok -isnot [bool] -or -not $health.ok) { throw 'MOSS diagnostics did not confirm readiness.' }
        }
        elseif ($RequireAuthentication -or $response.Status -notin @(404, 405)) {
            throw 'MOSS instance authentication failed on port 18221.'
        }
    }
    if (-not $owner -or $response.Status -in @(404, 405)) {
        # Older MOSS versions exposed full instance health on this path.
        $response = Invoke-ChatRequest -Path '/api/health'
        if ($null -eq $response) { return $null }
        $health = $response.Data
        if ($response.Status -ne 200 -or -not $owner -or $null -eq $health -or
            ($health.PSObject.Properties['ok'] -and ($health.ok -isnot [bool] -or -not $health.ok))) {
            throw 'Unexpected service identity on port 18221.'
        }
    }
    if ($health.app -cne 'moss-local-chat' -or $health.status -cne 'ok' -or
        ($health.pid -isnot [int] -and $health.pid -isnot [long]) -or $health.pid -ne $owner.pid) {
        throw 'Unexpected service identity on port 18221.'
    }
    [pscustomobject]@{Health = $health; Owner = $owner}
}

$state = Get-ChatHealth
if ($Stop) {
    if ($null -eq $state) { Write-Output 'MOSS is stopped.'; return }
    $owner = $state.Owner
    $payload = @{token=$owner.token} | ConvertTo-Json -Compress
    $shutdown = Invoke-ChatRequest -Path '/api/shutdown' -Body $payload
    if ($null -eq $shutdown -or $shutdown.Status -lt 200 -or $shutdown.Status -ge 300) {
        throw 'MOSS did not accept the shutdown request.'
    }
    for ($i=0; $i -lt 40; $i++) {
        if (-not (Get-Process -Id $owner.pid -ErrorAction SilentlyContinue)) { Write-Output 'MOSS stopped.'; return }
        Start-Sleep -Milliseconds 250
    }
    throw 'MOSS is still stopping. See prototype/logs.'
}

$QwenBackend = $QwenBackend.ToLowerInvariant()
if ($VulkanDevice) {
    $VulkanDevice = 'Vulkan' + $VulkanDevice.Substring(6)
    if ($QwenBackend -notin @('auto', 'vulkan')) { throw 'VulkanDevice requires the auto or vulkan backend.' }
}
if ($AllowCpu -and $QwenBackend -ne 'auto') { throw 'AllowCpu applies to automatic backend selection.' }

if ($null -eq $state) {
    & uv sync --directory $appDir --frozen --inexact --python 3.11.15
    if ($LASTEXITCODE) { throw 'Could not prepare the prototype environment.' }
    $logs = Join-Path $appDir 'logs'
    New-Item -ItemType Directory -Force -Path $logs | Out-Null
    $stamp = "$(Get-Date -Format yyyyMMdd-HHmmss-ffff)-$PID"
    $outLog = Join-Path $logs "$stamp.stdout.log"
    $errLog = Join-Path $logs "$stamp.stderr.log"
    $arguments = @('-u', 'serve.py')
    if ($MemoryUrl) { $arguments += @('--memory-url', $MemoryUrl) }
    if ($QwenBackend -ne 'auto') { $arguments += @('--qwen-backend', $QwenBackend) }
    if ($VulkanDevice) { $arguments += @('--vulkan-device', $VulkanDevice) }
    if ($AllowCpu) { $arguments += '--allow-cpu' }
    $proc = Start-Process -FilePath $python -ArgumentList $arguments -WorkingDirectory $appDir -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    $launchError = $null
    for ($i=0; $i -lt 150; $i++) {
        if ($proc.HasExited) {
            if ($null -eq $launchError) {
                $launchError = [string](Get-Content -Raw -Encoding UTF8 -LiteralPath $errLog)
                $collisionWait = [System.Diagnostics.Stopwatch]::StartNew()
            }
            # A concurrent launcher may already own the port or still be publishing its instance file.
            try { $state = Get-ChatHealth -RequireAuthentication }
            catch { $state = $null }
            if ($null -eq $state -and ($launchError -notmatch '\[WinError 10048\]' -or
                $collisionWait.ElapsedMilliseconds -ge 4000)) {
                throw $launchError
            }
        }
        else {
            $state = Get-ChatHealth -LauncherProcessId $proc.Id
        }
        if ($null -ne $state) { break }
        Start-Sleep -Milliseconds 400
    }
    if ($null -eq $state -and $null -ne $launchError) { throw $launchError }
}
if ($null -eq $state) { throw 'MOSS is unavailable on port 18221. See prototype/logs.' }
$health = $state.Health
if ($MemoryUrl -and $health.memory_url -ne $MemoryUrl) { throw 'Close the current MOSS service with .\chat.ps1 -Stop before changing the memory service.' }
if (($PSBoundParameters.ContainsKey('QwenBackend') -and $health.qwen_backend -ne $QwenBackend) -or
    ($VulkanDevice -and $health.vulkan_device -ne $VulkanDevice) -or
    ($PSBoundParameters.ContainsKey('AllowCpu') -and $health.allow_cpu -ne $AllowCpu.IsPresent)) {
    throw 'Close the current MOSS service with .\chat.ps1 -Stop before changing local Qwen startup options.'
}
Write-Output "$url/"
if ($Open) { Start-Process "$url/" }
