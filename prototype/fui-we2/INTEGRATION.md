# MOSS 550W WE2 FUI 全量对齐主题合入指南（INTEGRATION.md）

本文档说明在独立预览验收通过后，如何将 `agent-lab/prototype/fui-we2/` 以**零回归第二主题（WE2）**平滑合入 `serve.py` 与既有 `fui/public/` 控制台，同时保留既有 WE1 控制台为默认或可随时无损热切。

---

## 1. 当前隔离架构（验收阶段）

- 全部静态资源与脚本位于 `agent-lab/prototype/fui-we2/`，未修改任何 `serve.py` 或 `fui/public/` 文件。
- 独立启动脚本 `start-we2.ps1` 拉起 `dev_proxy.py`（默认监听 `127.0.0.1:18550`），透明反代 `/api/*`、`/ws/*`、`/media/*`、`/fui/*`、`/drafts/*`、`/conversation-assets/*`、`/static/*` 到 `http://127.0.0.1:18221`，并自动重写 `Host`/`Origin` 与透传 `Cookie` / SSE / WebSocket。
- 同源 3D 线框注入代理路由（位于 `dev_proxy.py` 通用静态路由之前）：
  - `GET /we2-stage/moss-view.js` → 透传上游 `/conversation-assets/moss-view.js`（确保 `import.meta.url` 将 `./moss-render.js` 解析到同目录 `/we2-stage/moss-render.js`）。
  - `GET /we2-stage/moss-render.js` → 返回本地 `js/we2-stage-reveal-worker.js`（挂接 `self.__THREE_DEVTOOLS__` 实现 Real-Model Wireframe → Solid 扫光脉冲 / 四段装配备电 / 吊轨运行时隐显优化）。
- 离线验收无需启动后端：访问 `http://127.0.0.1:18550/?sim=1` 或 `?beat=nominal|listening|thinking|speaking|degraded|critical`，以及 `http://127.0.0.1:18550/wall?sim=1`。

---

## 2. 合入主服务 `serve.py` 路由方案（推荐）

合入时仅需在 `serve.py` 增加静态挂载、`/we2-stage/*` 3D 线框 worker 路由与首页主题分流，**不改动任何业务 API 契约**：

### 2.1 挂载静态目录与 `/we2-stage/*`
```python
fui_we2_dir = ROOT / "fui-we2"
app.router.add_get("/we2-stage/moss-view.js", serve_moss_view_asset)  # 复用 /conversation-assets/moss-view.js
app.router.add_get("/we2-stage/moss-render.js", lambda req: web.FileResponse(fui_we2_dir / "js/we2-stage-reveal-worker.js"))
app.router.add_static("/fui-we2/", fui_we2_dir, follow_symlinks=False)
```
同时在 `serve.py` 的 `_GZIP_EXTS` 静态缓存中复用现有 `.js`/`.css`/`.svg`/`.woff2` 压缩与 `Cache-Control: no-cache` 策略，并确认 CSP 允许 `blob:` 音频/图片及同源 `ws:`/`wss:`。

### 2.2 根路径 `/` 的 `?theme=we2`、`localStorage['moss.theme']` 与 Cookie 路由
在 `serve.py` 的首页处理器（`/` 与 `/index.html`）按以下优先级解析主题：
1. **URL 查询参数优先**：
   - `/?theme=we2`（可选附加 `&scene=550w|paris|earth-wall|elevator|optical`）：返回 `fui-we2/index.html`，并写入 `Set-Cookie: moss_fui_theme=we2; Path=/; SameSite=Lax; Max-Age=31536000`。
   - `/?theme=we1`：返回既有 `fui/public/index.html`，并更新 `Set-Cookie: moss_fui_theme=we1; Path=/; SameSite=Lax; Max-Age=31536000`。
2. **Cookie / 客户端本地偏好回退**：
   - 未显式传 `?theme=` 时，服务端读取 `request.cookies.get("moss_fui_theme", "we1")`。
   - 前端可在入口处按 `localStorage['moss.theme']` 同步 Cookie（切换至 WE2 时写 `localStorage['moss.theme'] = 'we2'`，切回 WE1 时写 `'we1'`），默认仍以 `we1` 兜底以保证既有 `release_gate.py` 100% 兼容。
3. **态势大屏路由**：
   - 新增 `GET /wall` -> 返回 `fui-we2/wall.html`（默认 `data-scene="earth-wall"`，直连同源 `/api/*`）。

> **注意**：合入到 `/fui-we2/` 子路径后，在 `fui-we2/index.html` 与 `fui-we2/wall.html` 头部注入 `<base href="/fui-we2/">`（或保留根路由挂载），确保 `./vendor/we2/...`、`./styles/...`、`./js/...` 正确解析，同时 `/api/*`、`/ws/*`、`/we2-stage/*`、`/media/*`、`/conversation-assets/*` 保持根绝对路径不变。

---

## 3. 全量对齐模块与双向主题热切

1. **双向无损热切**：
   - 在既有 WE1 设置面板（`fui/public/`）新增主题切换入口「切换至 WE2 冷黑控制台」：写入 `localStorage['moss.theme'] = 'we2'` 并导航至 `/?theme=we2`。
   - 在 WE2 设置工作台 `DISPLAY` 页签（`fui-we2/js/settings-tabs.js`）及 `Cmd+K` 命令面板（`fui-we2/js/modals.js`）已内置返回入口「切回 WE1 驾驶舱」：导航至 `/?theme=we1`。
2. **全量功能模块清单**：
   - `js/stage-controller.js` + `js/we2-stage-reveal-worker.js` + `js/reveal/*` + `js/infinity-neural.js`：统一 Real-Model `SOLID/WIRE/PULSE/ASSEM` 显影、零销毁离屏 WebGL 缓存、`RAIL` 吊轨显隐、`∞` GPU 神经大脑、数字孪生动作与 18 情绪光圈共振。
   - `js/voice-duplex.js` + `js/telemetry-vox.js`：云端实时 `LIVE`、本地全双工 `DUPLEX`、全局会议静音（`Ctrl+Shift+M`）、双路 `setSinkId`、LRC 同步歌词、B 站多 P 切换与真实回执上报。
   - `js/dialogue-view.js` + `js/ops-rail.js` + `js/brain-hub.js`：情绪滤波条、截屏（`Alt+S`）/摄像头/Windows 读屏、MCP Elicitations、Generative UI 小部件、5 页签大脑中枢（Soul/SAG/RSI/v11/IoT-MCP）。
   - `js/settings-tabs.js` + `js/modals.js` + `js/i18n-we2.js` + `js/app.js`：7 页签设置工作台、BSC-IQC 双面工牌、城市选择器、声纹门禁、144K 词典（默认模型域 `omnivoice`）、中英双语、Tauri v2 桌面桥接。
3. **偏好键对齐**：
   - `console_settings.py` 的 `C_ALLOWED_PREF_KEYS` 已覆盖 `badge`、`city_id`、`city_manual`、`oled_palette`、`meeting_mute`、`locale`、`tts_enabled`、`personality_id`，保证 C 级访客与 CS 管理员跨设备同步零 `HTTP 403`。

---

## 4. 合入前门禁核对清单

- [ ] `F:\moss\agent-lab\prototype\.venv\Scripts\python.exe "C:\Users\dingb\.gemini\config\skills\wandering-earth-2-fui-design\scripts\we2_lint.py" "F:\moss\agent-lab\prototype\fui-we2"` 输出 `0 errors · 0 warnings`。
- [ ] 对 `fui-we2/js/` 下全部 `.js` 文件（含 `js/reveal/`）执行 `node --check` 全部通过。
- [ ] `python gate_static_audit.py` 与 `python release_gate.py` 在 `agent-lab/` 全绿（WE1 默认入口与既有全部单测零回归）。
- [ ] 实机 Playwright Edge 验收 `/?theme=we1` <-> `/?theme=we2` 切换、`1920×950` / `2560×1080` / `390×844` 全屏零溢出、`550W 3D -> ∞ NEURAL -> OPTICAL -> 550W 3D` 零重载切屏，以及 CS / C 双角色全程 `HTTP 4xx/5xx === 0`。
