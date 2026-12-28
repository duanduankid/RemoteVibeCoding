# 一键更新脚本：拉取最新 Git 代码 -> 增量安装依赖 -> 重新编译桌面伴侣 -> 校验 Hook -> 全量离线自测 -> 脱离重启常驻服务
# 严格保护本机 notify\feishu-config.json 与所有运行时状态文件（绝不覆盖密钥与会话映射）

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$notifyDir = Join-Path $root 'notify'

Write-Output '====================================================='
Write-Output 'RemoteVibeCoding 一键同步更新'
Write-Output '====================================================='

# 1. 拉取远程仓库最新代码
Write-Output '[1/5] 正在从 Git 拉取最新代码...'
Push-Location $root
try {
    & git pull --ff-only
    if ($LASTEXITCODE -ne 0) { throw 'git pull 失败，请先检查本地是否有未提交改动或网络状态。' }
} finally {
    Pop-Location
}

# 2. 按需补齐 Node 依赖（飞书 SDK 与 RemoteVibeHub ws 依赖）
Write-Output '[2/5] 检查 Node 运行依赖...'
Push-Location $notifyDir
try {
    $hasLark = Test-Path (Join-Path $notifyDir 'node_modules\@larksuiteoapi\node-sdk')
    $hasWs = Test-Path (Join-Path $notifyDir 'node_modules\ws')
    if ((-not $hasLark) -or (-not $hasWs)) {
        & npm.cmd install
        if ($LASTEXITCODE -ne 0) { throw 'npm install 失败。' }
    } else {
        Write-Output '依赖已就绪。'
    }
} finally {
    Pop-Location
}

# 3. 停止旧常驻进程（严禁删除 notify\inflight 与会话映射文件）
Write-Output '[3/5] 停止旧版本常驻进程...'
$pidFile = Join-Path $notifyDir '.feishu-bridge.pid'
$hubPidFile = Join-Path $notifyDir '.hub-agent.pid'
foreach ($pf in @($pidFile, $hubPidFile)) {
    if (Test-Path $pf) {
        $bp = (Get-Content $pf -Raw -ErrorAction SilentlyContinue).Trim()
        if ($bp -match '^\d+$') { Stop-Process -Id ([int]$bp) -Force -ErrorAction SilentlyContinue }
        Remove-Item $pf -Force -ErrorAction SilentlyContinue
    }
}
Get-Process -Name 'AntigravityFocusNav' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 600

# 4. 确保本机全局 hooks.json 指向当前目录并运行全量离线自测（含重新编译）
Write-Output '[4/5] 校验 Hook、重新编译并执行全量离线自测...'
$hooksPath = Join-Path $env:USERPROFILE '.gemini\config\hooks.json'
$notifyScript = Join-Path $notifyDir 'feishu-notify.js'
$env:UPD_HOOKS_PATH = $hooksPath
$env:UPD_NOTIFY_SCRIPT = $notifyScript
$updHookJs = @'
const fs = require('fs');
const path = require('path');
const hooksPath = process.env.UPD_HOOKS_PATH;
const notifyScript = process.env.UPD_NOTIFY_SCRIPT;
const dir = path.dirname(hooksPath);
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
let data = {};
if (fs.existsSync(hooksPath)) {
  try { data = JSON.parse(fs.readFileSync(hooksPath, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { data = {}; }
}
const q = String.fromCharCode(34);
const cmd = 'node ' + q + notifyScript + q;
data['feishu-project-notify'] = { PreInvocation: [{ command: cmd }], Stop: [{ command: cmd }] };
fs.writeFileSync(hooksPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
console.log('HOOKS_SYNCED_OK');
'@
$updHookJs | & node
if ($LASTEXITCODE -ne 0) { throw '更新全局 hooks.json 失败。' }
Remove-Item Env:UPD_HOOKS_PATH, Env:UPD_NOTIFY_SCRIPT -ErrorAction SilentlyContinue

powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'run-tests.ps1')
if ($LASTEXITCODE -ne 0) { throw '更新后离线自测未通过，已停止启动。' }

# 5. 脱离终端启动新版桌面伴侣与飞书长连接
Write-Output '[5/5] 重新启动常驻桌面伴侣与飞书长连接...'
Start-Process -FilePath 'explorer.exe' -ArgumentList (Join-Path $root 'AntigravityFocusNav.exe')
Start-Sleep -Seconds 3

$nav = Get-Process -Name 'AntigravityFocusNav' -ErrorAction SilentlyContinue
Write-Output ("NAV_PIDS=" + (($nav | ForEach-Object { $_.Id }) -join ','))
if (Test-Path $pidFile) {
    $newBp = (Get-Content $pidFile -Raw -ErrorAction SilentlyContinue).Trim()
    Write-Output ("BRIDGE_PID=" + $newBp)
}
if (Test-Path $hubPidFile) {
    $newHp = (Get-Content $hubPidFile -Raw -ErrorAction SilentlyContinue).Trim()
    Write-Output ("HUB_AGENT_PID=" + $newHp)
}
Write-Output 'UPDATE_COMPLETED_OK'
