#!/usr/bin/env bash
# MOSS 550W v9.6 macOS & Linux Native Desktop Build Script
# Builds .dmg/.app on macOS and .AppImage/.deb on Linux via Tauri v2.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${DESKTOP_DIR}"

echo "=== MOSS 550W Desktop Build ($(uname -s) / $(uname -m)) ==="

# 1. Check Node.js & npm
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "[ERROR] Node.js / npm not found in PATH. Please install Node.js 20+." >&2
  exit 1
fi
echo "[OK] Node: $(node --version) | npm: $(npm --version)"

# 2. Check Rust toolchain (rustc & cargo)
if ! command -v rustc >/dev/null 2>&1 || ! command -v cargo >/dev/null 2>&1; then
  echo "[ERROR] Rust toolchain (rustc / cargo) is missing." >&2
  echo "Install Rust in one line:" >&2
  echo "  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh" >&2
  if [[ "$(uname -s)" == "Darwin" ]]; then
    echo "Also ensure Xcode Command Line Tools are installed: xcode-select --install" >&2
  else
    echo "Also ensure C build tools are installed (e.g. build-essential on Debian/Ubuntu)." >&2
  fi
  exit 1
fi
echo "[OK] rustc: $(rustc --version)"
echo "[OK] cargo: $(cargo --version)"

# 3. Ensure native icons exist
REQUIRED_ICONS=(
  "src-tauri/icons/32x32.png"
  "src-tauri/icons/128x128.png"
  "src-tauri/icons/128x128@2x.png"
  "src-tauri/icons/icon.png"
  "src-tauri/icons/icon.ico"
  "src-tauri/icons/icon.icns"
)
MISSING_ICON=0
for icon in "${REQUIRED_ICONS[@]}"; do
  if [[ ! -f "${icon}" ]]; then
    MISSING_ICON=1
    break
  fi
done

if [[ "${MISSING_ICON}" -eq 1 ]]; then
  echo "[INFO] Generating missing 550W icons..."
  if command -v python3 >/dev/null 2>&1; then
    python3 scripts/generate_icons.py
  elif command -v python >/dev/null 2>&1; then
    python scripts/generate_icons.py
  else
    echo "[ERROR] Python 3 is required to generate icons (scripts/generate_icons.py)." >&2
    exit 1
  fi
else
  echo "[OK] All 6 native icon assets present."
fi

# 4. Detect OS & check system dependencies
OS_NAME="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "${OS_NAME}" in
  darwin)
    BUILD_SCRIPT="build:mac"
    if ! xcode-select -p >/dev/null 2>&1; then
      echo "[ERROR] Xcode Command Line Tools not found. Run: xcode-select --install" >&2
      exit 1
    fi
    ;;
  linux)
    BUILD_SCRIPT="build:linux"
    if command -v pkg-config >/dev/null 2>&1; then
      if ! pkg-config --exists webkit2gtk-4.1; then
        echo "[ERROR] Missing WebKitGTK 4.1 development headers (webkit2gtk-4.1)." >&2
        echo "On Ubuntu/Debian install:" >&2
        echo "  sudo apt-get update && sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf" >&2
        exit 1
      fi
      if ! pkg-config --exists ayatana-appindicator3-0.1 && ! pkg-config --exists appindicator3-0.1; then
        echo "[ERROR] Missing system tray library (libappindicator3-dev or libayatana-appindicator3-dev)." >&2
        echo "On Ubuntu/Debian install:" >&2
        echo "  sudo apt-get update && sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf" >&2
        exit 1
      fi
      echo "[OK] Linux WebKitGTK & AppIndicator headers verified."
    else
      echo "[WARN] pkg-config not found; skipping GTK/WebKit library preflight."
    fi
    ;;
  *)
    echo "[ERROR] Unsupported Unix OS '${OS_NAME}'. Use scripts/build-win.ps1 on Windows." >&2
    exit 1
    ;;
esac

# 5. Install npm dependencies & run Tauri bundle build
echo "[INFO] Running npm install..."
npm install

echo "[INFO] Running npm run ${BUILD_SCRIPT}..."
npm run "${BUILD_SCRIPT}"

# 6. Print output artifact paths
BUNDLE_DIR="${DESKTOP_DIR}/src-tauri/target/release/bundle"
echo ""
echo "=== Build Complete ==="
if [[ "${OS_NAME}" == "darwin" ]]; then
  find "${BUNDLE_DIR}" \( -name "*.dmg" -o -name "*.app" \) -maxdepth 2 2>/dev/null || true
else
  find "${BUNDLE_DIR}" \( -name "*.AppImage" -o -name "*.deb" -o -name "*.rpm" \) -maxdepth 2 2>/dev/null || true
fi
