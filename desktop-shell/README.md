# MOSS 550W Native Desktop Client (`desktop-shell`)

> **v9.6 True Native Desktop Shell (Tauri v2 · Rust + OS Native WebView)**  
> 零浏览器独立桌面客户端 · 系统托盘 · 全局快捷键 · 静默托管 `serve.py`

---

## 核心特性 / Key Features

- **零浏览器独立运行 (Zero-Browser Standalone Window)**：基于 Tauri v2 与系统原生 WebView（Windows Edge WebView2 / macOS WKWebView / Linux WebKitGTK），安装包约 5–10 MB；纯黑 `#010305` 启动屏与无边框 550W 1px 窗控按钮（仅在桌面端显现，普通浏览器自动隐藏）。
- **静默后端托管 (Silent Sidecar Management)**：自动定位本机 `prototype/serve.py` 与 `.venv` Python；优先探测 `http://127.0.0.1:18221/api/health`（禁用系统代理），若已运行则无冲突附着，否则以无黑框模式拉起并将日志写入 `prototype/logs/desktop-shell.log`；退出时读取 `instance.json` 鉴权调用 `POST /api/shutdown` 并回收子进程。
- **系统托盘与全局快捷键 (System Tray & Global Hotkey)**：关闭窗口默认缩回托盘保持后台运行；托盘菜单支持显隐窗口、沉浸舱（Zen）、大脑中枢（Brain）、重启后端与彻底退出；随时按 **`Alt+Shift+M`** 呼出或隐藏主窗口。
- **单实例保护 (Single Instance Lock)**：重复启动自动激活已有 550W 桌面窗口，避免多开冲突。

---

## 本地一键打包 / Local One-Click Build

### Windows (`.exe` NSIS + `.msi` WiX)

**前置依赖 / Prerequisites**:
1. Node.js 20+ (`winget install -e --id OpenJS.NodeJS.LTS`)
2. Rust 工具链与 MSVC Build Tools (`winget install -e --id Rustlang.Rustup`，并勾选 Visual Studio Build Tools "使用 C++ 的桌面开发")
3. Microsoft Edge WebView2 Runtime（Windows 11 默认自带）

```powershell
cd desktop-shell
powershell -ExecutionPolicy Bypass -File scripts/build-win.ps1
```

产物输出路径 / Output installers:
- `src-tauri/target/release/bundle/nsis/MOSS 550W_9.6.0_x64-setup.exe`
- `src-tauri/target/release/bundle/msi/MOSS 550W_9.6.0_x64_en-US.msi`

---

### macOS (`.dmg` + `.app`)

**前置依赖 / Prerequisites**:
1. Xcode Command Line Tools (`xcode-select --install`)
2. Node.js 20+ & Rust (`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`)

```bash
cd desktop-shell
bash scripts/build-unix.sh
```

产物输出路径 / Output bundles:
- `src-tauri/target/release/bundle/dmg/MOSS 550W_9.6.0_*.dmg`
- `src-tauri/target/release/bundle/macos/MOSS 550W.app`

---

### Linux (`.AppImage` + `.deb` + `.rpm`)

**前置依赖 / Prerequisites (Ubuntu / Debian)**:
```bash
sudo apt-get update && sudo apt-get install -y \
  libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf rpm
```
并安装 Node.js 20+ 与 Rust (`rustup`)。

```bash
cd desktop-shell
bash scripts/build-unix.sh
```

产物输出路径 / Output packages:
- `src-tauri/target/release/bundle/appimage/MOSS 550W_9.6.0_amd64.AppImage`
- `src-tauri/target/release/bundle/deb/MOSS 550W_9.6.0_amd64.deb`
- `src-tauri/target/release/bundle/rpm/MOSS 550W-9.6.0-1.x86_64.rpm`

---

## GitHub Actions 三端自动出包 / Automated 3-OS CI Release

仓库已配置 [`.github/workflows/release-desktop.yml`](../.github/workflows/release-desktop.yml)：
- 推送 `v*` 标签（如 `git tag v9.6.0 && git push origin v9.6.0`）或在 GitHub Actions 页面手动触发 `workflow_dispatch`；
- 自动在 `windows-latest`（NSIS/MSI）、`macos-latest`（Apple Silicon + Intel DMG/App）、`ubuntu-22.04`（AppImage/DEB/RPM）上并行编译并生成 Draft Release 安装包。

---

## 开发调试 / Development

```bash
cd desktop-shell
npm install
npm run icons   # 重新生成 550W 多平台图标
npm run dev     # 启动 Tauri 热开发窗口
```
