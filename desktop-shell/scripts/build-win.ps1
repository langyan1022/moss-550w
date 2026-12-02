# MOSS 550W v9.6 Windows Native Desktop Build Script
# Builds NSIS (.exe) and WiX (.msi) installers via Tauri v2.

$ErrorActionPreference = "Stop"

$DesktopShellRoot = Split-Path -Parent $PSScriptRoot
Push-Location $DesktopShellRoot
try {
    Write-Host "=== MOSS 550W Desktop Build (Windows x64) ===" -ForegroundColor Cyan

    # 1. Check Node.js & npm
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    if (-not $nodeCmd -or -not $npmCmd) {
        Write-Host "[ERROR] Node.js / npm not found in PATH." -ForegroundColor Red
        Write-Host "Install Node.js 20+ (LTS) via:" -ForegroundColor Yellow
        Write-Host "  winget install -e --id OpenJS.NodeJS.LTS"
        exit 1
    }
    Write-Host "[OK] Node: $(& node --version) | npm: $(& npm --version)"

    # 2. Check Rust toolchain (rustc & cargo)
    $rustcCmd = Get-Command rustc -ErrorAction SilentlyContinue
    $cargoCmd = Get-Command cargo -ErrorAction SilentlyContinue
    if (-not $rustcCmd -or -not $cargoCmd) {
        Write-Host "[ERROR] Rust toolchain (rustc / cargo) is not installed or not in PATH." -ForegroundColor Red
        Write-Host "Run this 1-line command to install Rust, then restart your terminal:" -ForegroundColor Yellow
        Write-Host "  winget install -e --id Rustlang.Rustup" -ForegroundColor White
        Write-Host "Note: Visual Studio Build Tools ('Desktop development with C++' workload) is also required for MSVC linking." -ForegroundColor Yellow
        exit 1
    }
    Write-Host "[OK] rustc: $(& rustc --version)"
    Write-Host "[OK] cargo: $(& cargo --version)"

    # 3. Check Microsoft Edge WebView2 Runtime
    $wv2Guid = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
    $wv2Keys = @(
        "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$wv2Guid",
        "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\$wv2Guid",
        "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$wv2Guid"
    )
    $wv2Found = $false
    foreach ($k in $wv2Keys) {
        if (Test-Path $k) {
            $pv = (Get-ItemProperty -Path $k -ErrorAction SilentlyContinue).pv
            if ($pv) {
                Write-Host "[OK] Edge WebView2 Runtime: $pv"
                $wv2Found = $true
                break
            }
        }
    }
    if (-not $wv2Found) {
        Write-Host "[WARN] Edge WebView2 Runtime registry key not detected. Windows 11 includes it by default; if installer launch fails, install WebView2 Evergreen Bootstrapper." -ForegroundColor Yellow
    }

    # 4. Ensure native icon assets exist
    $requiredIcons = @(
        "src-tauri\icons\32x32.png",
        "src-tauri\icons\128x128.png",
        "src-tauri\icons\128x128@2x.png",
        "src-tauri\icons\icon.png",
        "src-tauri\icons\icon.ico",
        "src-tauri\icons\icon.icns"
    )
    $missingIcons = $requiredIcons | Where-Object { -not (Test-Path $_) }
    if ($missingIcons.Count -gt 0) {
        Write-Host "[INFO] Generating missing 550W icons..." -ForegroundColor Cyan
        $pyCmd = Get-Command python -ErrorAction SilentlyContinue
        if ($pyCmd) {
            & python scripts/generate_icons.py
        } else {
            $pyLauncher = Get-Command py -ErrorAction SilentlyContinue
            if (-not $pyLauncher) {
                Write-Host "[ERROR] Python is required to generate icons (scripts/generate_icons.py)." -ForegroundColor Red
                exit 1
            }
            & py -3 scripts/generate_icons.py
        }
        if ($LASTEXITCODE -ne 0) {
            Write-Host "[ERROR] Icon generation failed." -ForegroundColor Red
            exit $LASTEXITCODE
        }
    } else {
        Write-Host "[OK] All 6 native icon assets present."
    }

    # 5. Install npm dependencies (@tauri-apps/cli)
    Write-Host "[INFO] Running npm install..." -ForegroundColor Cyan
    & npm install
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] npm install failed." -ForegroundColor Red
        exit $LASTEXITCODE
    }

    # 6. Build NSIS (.exe) & WiX (.msi) installers
    Write-Host "[INFO] Building Windows NSIS (.exe) and MSI (.msi) bundles..." -ForegroundColor Cyan
    & npm run build:win
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] Tauri Windows build failed." -ForegroundColor Red
        exit $LASTEXITCODE
    }

    # 7. Print exact installer output paths
    $bundleRoot = Join-Path $DesktopShellRoot "src-tauri\target\release\bundle"
    $nsisFiles = Get-ChildItem -Path (Join-Path $bundleRoot "nsis") -Filter "*.exe" -ErrorAction SilentlyContinue
    $msiFiles = Get-ChildItem -Path (Join-Path $bundleRoot "msi") -Filter "*.msi" -ErrorAction SilentlyContinue

    Write-Host "`n=== Build Complete ===" -ForegroundColor Green
    if ($nsisFiles) {
        foreach ($f in $nsisFiles) {
            Write-Host "  [NSIS .exe] $($f.FullName)" -ForegroundColor Green
        }
    } else {
        Write-Host "  [NSIS .exe] $(Join-Path $bundleRoot 'nsis\MOSS 550W_9.6.0_x64-setup.exe')" -ForegroundColor Yellow
    }
    if ($msiFiles) {
        foreach ($f in $msiFiles) {
            Write-Host "  [MSI  .msi] $($f.FullName)" -ForegroundColor Green
        }
    } else {
        Write-Host "  [MSI  .msi] $(Join-Path $bundleRoot 'msi\MOSS 550W_9.6.0_x64_en-US.msi')" -ForegroundColor Yellow
    }
} finally {
    Pop-Location
}
