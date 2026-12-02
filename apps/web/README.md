# React + TypeScript + Vite

## 桌面程式打包

`pnpm build:desktop:windows` 會執行 `tauri build --bundles nsis`。`--bundles` 選擇封裝格式，Rust 編譯目標仍預設為目前的主機平台。從 WSL 的 Bash 執行時，即使指令成功結束並顯示 `Built application at: …/release/app`，產物仍是 Linux 執行檔。可用 `rustc -vV` 查看 `host`。

### Windows x64 NSIS 安裝檔

在 Windows 安裝 Node.js、pnpm、Rust 的 `x86_64-pc-windows-msvc` 工具鏈、Microsoft C++ Build Tools（含 Windows SDK）與 WebView2 Runtime。請在 Windows PowerShell 切到 Windows 磁碟上的專案根目錄，例如 `C:\projects\ergasia`。[Tauri Windows 前置需求](https://v2.tauri.app/start/prerequisites/#windows)

```powershell
pnpm --filter "web..." install --frozen-lockfile
# 如需指定發行版的預設同步網址，可在建置前設定
# $env:VITE_API_URL = 'https://your-production-api.example.com'
pnpm build:desktop:windows
```

從該工作目錄開啟 `apps\web\src-tauri\target\release\bundle\nsis\`。安裝檔名如 `Ergasia_0.1.0_x64-setup.exe`。[Tauri Windows 安裝檔文件](https://v2.tauri.app/distribute/windows-installer/)

### 從 WSL 帶目前的修改到 Windows 打包

若目前的程式碼在 WSL，從 **WSL 的專案根目錄**封存打包所需的原始碼。這會納入已追蹤檔案的目前內容，以及尚未加入 Git 且未被忽略的前端檔案。

```bash
mkdir -p apps/web/src-tauri/target
stage=$(mktemp -d "$PWD/apps/web/src-tauri/target/windows-nsis.XXXXXX")
git ls-files -z --cached --others --exclude-standard -- \
  package.json pnpm-lock.yaml pnpm-workspace.yaml apps/web apps/api/package.json packages \
  | sort -zu | tar --null -T - -cf "$stage/source.tar" \
  && wslpath -w "$stage/source.tar"
```

再開 **Windows PowerShell**，貼上 `wslpath` 印出的路徑，將原始碼解到 Windows 暫存目錄。

```powershell
$source = Read-Host '貼上 WSL 封存檔路徑'
$buildRoot = Join-Path $env:TEMP ('ergasia-nsis-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $buildRoot | Out-Null
$archive = Join-Path $buildRoot 'source.tar'
Copy-Item -LiteralPath $source -Destination $archive
tar.exe -xf $archive -C $buildRoot
if ($LASTEXITCODE -ne 0) { throw '無法解開原始碼封存檔。' }
Set-Location -LiteralPath $buildRoot
```

在此目錄執行上節的兩條 `pnpm` 指令。安裝檔會出現在此 Windows 暫存專案的 `apps\web\src-tauri\target\release\bundle\nsis\`，可將 `*-setup.exe` 複製回原專案的同名目錄。

### Linux 與 WSL 套件

```bash
VITE_API_URL=https://your-production-api.example.com pnpm build:desktop:linux
```

`.deb` 與 `.rpm` 各自位於 `apps/web/src-tauri/target/release/bundle/` 的 `deb/` 和 `rpm/` 目錄。

桌面程式與同步 API 分開部署。同步網址可在建置時設為 `VITE_API_URL`，也可在桌面程式的設定頁修改。發行前可用以下指令驗證 API 與前端。

```bash
pnpm --filter api test
pnpm build:web
```

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

You can also install [eslint-plugin-react-x](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

### 雙裝置直連同步

1. 在 A 開啟「設定 → 與裝置同步」，填入本機欲使用的 IP，再按「開啟監聽」。使用 Tailscale 時可填 A 的 Tailscale IP。只填 IP 時採 TCP `39443`，須讓 B 能連到此埠。
2. 在 B 輸入 A 的 IP、連接埠及六位配對碼，按「配對並預覽」。首次連線會顯示對方的 TLS 憑證指紋，選「信任並配對」後才會送出配對碼。確認合併預覽後，即可同步兩端資料。
3. 兩端可離線記錄。A 開著時，B 會定時同步，也可在 B 按「立即同步」。若同一筆資料有衝突，在 A 的設定頁比對並選擇版本。
4. 換址時，在 A 按「儲存監聽位址」，再在 B 更新「對方位址」並儲存，繼續沿用既有配對。

配對碼有效五分鐘，輸錯五次即失效。可在 A 按「顯示配對資訊」取得新碼。B 會記住已信任的憑證指紋，偵測到憑證變更時會中止連線。首次合併的資料上限為 4 MiB。兩端同步已儲存的區塊、計時片段、區塊組與標籤。計時中的狀態與草稿各自留在本機。

### 雙裝置 Docker 測試

在專案根目錄執行 `pnpm test:p2p:docker`。需要可存取的 Docker daemon、Docker Compose 與網路，以下載映像及建置依賴；首次建置會編譯 Linux Tauri 應用程式。測試在隔離的 Compose 內部網路啟動兩個非 root 容器，各有獨立資料卷，結束時刪除本次測試的容器與資料卷。失敗時，記錄、畫面截圖與 HTML 會寫入 `tests/p2p/artifacts/`。
