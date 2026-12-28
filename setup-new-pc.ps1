# 新 Windows 电脑一键初始化脚本（方案 A：一机一专属主机器人 + 共用镜像机器人）
# 支持双模式：
# 1. 双击「一键初始化新电脑.bat」：交互式引导填写本机参数
# 2. AI 自动化参数模式：传入 -MachineName / -AppId / -AppSecret 等参数非交互一次性完成全部配置

param(
    [switch]$NonInteractive,
    [string]$MachineName = '',
    [string]$AppId = '',
    [string]$AppSecret = '',
    [string]$OwnerOpenId = '',
    [string]$MirrorAppId = '',
    [string]$MirrorAppSecret = '',
    [string]$HubWsUrl = '',
    [string]$HubAgentToken = '',
    [string]$HubMachineId = '',
    [switch]$DisableLegacyFeishuGroups,
    [switch]$EnableAutoStart,
    [switch]$InstallRemoteHub,
    [switch]$ImportRemoteTemplate,
    [switch]$ForceConfig,
    [switch]$SkipLaunch
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$notifyDir = Join-Path $root 'notify'
$configPath = Join-Path $notifyDir 'feishu-config.json'
$examplePath = Join-Path $notifyDir 'feishu-config.example.json'

Write-Output '====================================================='
Write-Output 'RemoteVibeCoding 新 Windows 电脑一键初始化向导'
Write-Output '====================================================='
Write-Output ("项目目录: " + $root)

# 步骤 1：检查 Node.js 与 Windows 内置 .NET 4 编译器
Write-Output ''
Write-Output '[1/7] 检查基础运行环境...'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw '未检测到 Node.js，请先从 https://nodejs.org 安装 LTS 版本（或执行 winget install OpenJS.NodeJS.LTS）后再重新运行本脚本。'
}
Write-Output ("Node.js 版本: " + (& node -v))

$cscPath = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $cscPath)) {
    throw "未找到 Windows 内置 .NET 4 编译器: $cscPath"
}
Write-Output 'Windows .NET 编译器检查通过。'

# 步骤 2：安装 Node 运行依赖（飞书 SDK + RemoteVibeHub ws）
Write-Output ''
Write-Output '[2/7] 检查并安装 Node 依赖 (node_modules)...'
$sdkDir = Join-Path $notifyDir 'node_modules\@larksuiteoapi\node-sdk'
$wsDir = Join-Path $notifyDir 'node_modules\ws'
if ((-not (Test-Path $sdkDir)) -or (-not (Test-Path $wsDir))) {
    Push-Location $notifyDir
    try {
        & npm.cmd install
        if ($LASTEXITCODE -ne 0) { throw 'npm install 失败，请检查网络连接。' }
    } finally {
        Pop-Location
    }
} else {
    Write-Output 'Node 依赖已就绪，跳过下载。'
}

# 步骤 3：编译本机桌面伴侣 AntigravityFocusNav.exe
Write-Output ''
Write-Output '[3/7] 编译桌面伴侣 AntigravityFocusNav.exe...'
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
Start-Sleep -Milliseconds 400
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'build.ps1')
if ($LASTEXITCODE -ne 0) { throw 'AntigravityFocusNav.exe 编译失败。' }

# 步骤 4：写入本机私有配置 feishu-config.json（每台电脑独立，绝不纳入 Git）
Write-Output ''
Write-Output '[4/7] 配置本机专属飞书机器人凭证...'
$hasParamCreds = ((-not [string]::IsNullOrWhiteSpace($AppId)) -and (-not [string]::IsNullOrWhiteSpace($AppSecret))) -or ((-not [string]::IsNullOrWhiteSpace($HubWsUrl)) -and (-not [string]::IsNullOrWhiteSpace($HubAgentToken)))
$needWriteConfig = $true

if ((Test-Path $configPath) -and (-not $ForceConfig) -and (-not $hasParamCreds)) {
    if ($NonInteractive) {
        $needWriteConfig = $false
        Write-Output '检测到已有 feishu-config.json，非交互模式下保持原配置不变。'
    } else {
        $ans = Read-Host '检测到本机已有 notify\feishu-config.json，是否重新配置？(y/N，默认 N 保留现有配置)'
        if ($ans -notin @('y', 'Y', 'yes', 'YES')) {
            $needWriteConfig = $false
        }
    }
}

if ($needWriteConfig) {
    if (-not $hasParamCreds) {
        if ($NonInteractive) {
            throw '非交互模式下缺少 notify\feishu-config.json 且未传入 -HubWsUrl/-HubAgentToken 或 -AppId/-AppSecret 参数。'
        }
        Write-Output '请选择接入模式：'
        Write-Output '  [1] RemoteVibeHub 中枢模式（推荐：零新建飞书机器人，只需中枢地址与令牌）'
        Write-Output '  [2] 传统纯飞书多群模式（无需小主机，需在飞书后台新建本机主机器人）'
        $modeChoice = (Read-Host '请输入模式编号 (默认 1)').Trim()
        if ([string]::IsNullOrWhiteSpace($modeChoice) -or $modeChoice -eq '1') {
            if ([string]::IsNullOrWhiteSpace($MachineName)) {
                $MachineName = (Read-Host '1) 本电脑显示名称（例如 公司 / 家里 / 笔记本）').Trim()
            }
            if ([string]::IsNullOrWhiteSpace($HubMachineId)) {
                $HubMachineId = (Read-Host '2) 本电脑英文标识（例如 office / home / laptop，留空自动生成）').Trim()
            }
            $HubWsUrl = (Read-Host '3) 家庭小主机中枢 WebSocket 地址（例如 wss://hub.你的域名/ws/agent）').Trim()
            $HubAgentToken = (Read-Host '4) 家庭小主机中枢 agentToken').Trim()
            $DisableLegacyFeishuGroups = [System.Management.Automation.SwitchParameter]::Present
        } else {
            Write-Output '提示：请先在飞书个人版后台为本电脑建好专属主机器人，镜像机器人「我（电脑端）」可全机共用。'
            if ([string]::IsNullOrWhiteSpace($MachineName)) {
                $MachineName = (Read-Host '1) 本电脑标识名称（例如 公司 / 家里 / 笔记本，留空则不加机器前缀）').Trim()
            }
            $AppId = (Read-Host '2) 本电脑专属主机器人 App ID（例如 cli_xxxxxxxx）').Trim()
            $AppSecret = (Read-Host '3) 本电脑专属主机器人 App Secret').Trim()

            if ([string]::IsNullOrWhiteSpace($OwnerOpenId)) {
                $OwnerOpenId = (Read-Host '4) 你的飞书个人 Open ID（可留空，启动后给新机器人发任意一句话自动绑定）').Trim()
            }

            if ([string]::IsNullOrWhiteSpace($MirrorAppId)) {
                $MirrorAppId = (Read-Host '5) 共用镜像机器人「我（电脑端）」App ID（例如 cli_xxxxxxxx，可留空）').Trim()
            }

            if ([string]::IsNullOrWhiteSpace($MirrorAppSecret)) {
                $MirrorAppSecret = (Read-Host '6) 共用镜像机器人「我（电脑端）」App Secret（可留空稍后补填）').Trim()
            }
        }
    }

    $env:SETUP_CFG_PATH = $configPath
    $env:SETUP_EXAMPLE_PATH = $examplePath
    $env:SETUP_MACHINE_NAME = $MachineName.Trim()
    $env:SETUP_APP_ID = $AppId.Trim()
    $env:SETUP_APP_SECRET = $AppSecret.Trim()
    $env:SETUP_OWNER_ID = $OwnerOpenId.Trim()
    $env:SETUP_MIRROR_ID = $MirrorAppId.Trim()
    $env:SETUP_MIRROR_SECRET = $MirrorAppSecret.Trim()
    $env:SETUP_HUB_WS_URL = $HubWsUrl.Trim()
    $env:SETUP_HUB_AGENT_TOKEN = $HubAgentToken.Trim()
    $env:SETUP_HUB_MACHINE_ID = $HubMachineId.Trim()
    $env:SETUP_DISABLE_LEGACY = if ($DisableLegacyFeishuGroups) { '1' } else { '0' }

    $cfgJs = @'
const fs = require('fs');
const os = require('os');
const cfgPath = process.env.SETUP_CFG_PATH;
const exPath = process.env.SETUP_EXAMPLE_PATH;
const prev = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '')) : {};
const base = fs.existsSync(exPath) ? JSON.parse(fs.readFileSync(exPath, 'utf8').replace(/^\uFEFF/, '')) : {};
const prevMirrorSecret = (prev.mirrorBot && prev.mirrorBot.appSecret) || '';
const hubWsUrl = process.env.SETUP_HUB_WS_URL || (prev.hub && prev.hub.wsUrl) || '';
const hubToken = process.env.SETUP_HUB_AGENT_TOKEN || (prev.hub && prev.hub.agentToken) || '';
const machineName = process.env.SETUP_MACHINE_NAME || prev.machineName || os.hostname();
const machineId = (process.env.SETUP_HUB_MACHINE_ID || (prev.hub && prev.hub.machineId) || machineName).replace(/[^a-zA-Z0-9._-]/g, '_') || 'pc';
const out = Object.assign({}, base, prev, {
  enabled: true,
  mode: 'project_group',
  machineName,
  legacyFeishuGroupSync: process.env.SETUP_DISABLE_LEGACY === '1' ? false : (prev.legacyFeishuGroupSync !== false),
  appId: process.env.SETUP_APP_ID || prev.appId || '',
  appSecret: process.env.SETUP_APP_SECRET || prev.appSecret || '',
  ownerOpenId: process.env.SETUP_OWNER_ID || prev.ownerOpenId || '',
  groupNamePrefix: base.groupNamePrefix || '项目 · ',
  onlyWhenFullyIdle: true,
  mirrorBot: {
    appId: process.env.SETUP_MIRROR_ID || (prev.mirrorBot && prev.mirrorBot.appId) || '',
    appSecret: process.env.SETUP_MIRROR_SECRET || prevMirrorSecret,
  },
  hub: {
    enabled: Boolean(hubWsUrl && hubToken),
    machineId,
    machineName,
    wsUrl: hubWsUrl,
    agentToken: hubToken,
  },
});
fs.writeFileSync(cfgPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
console.log('FEISHU_CONFIG_WRITTEN=OK');
'@
    $cfgJs | & node
    if ($LASTEXITCODE -ne 0) { throw '写入 feishu-config.json 失败。' }

    Remove-Item Env:SETUP_CFG_PATH, Env:SETUP_EXAMPLE_PATH, Env:SETUP_MACHINE_NAME, Env:SETUP_APP_ID, Env:SETUP_APP_SECRET, Env:SETUP_OWNER_ID, Env:SETUP_MIRROR_ID, Env:SETUP_MIRROR_SECRET, Env:SETUP_HUB_WS_URL, Env:SETUP_HUB_AGENT_TOKEN, Env:SETUP_HUB_MACHINE_ID, Env:SETUP_DISABLE_LEGACY -ErrorAction SilentlyContinue
}

# 步骤 5：安全合并写入本机 Antigravity 全局 hooks.json（保留其他已有 Hook 配置）
Write-Output ''
Write-Output '[5/7] 写入 Antigravity 全局 Hook (PreInvocation + Stop)...'
$hooksPath = Join-Path $env:USERPROFILE '.gemini\config\hooks.json'
$notifyScript = Join-Path $notifyDir 'feishu-notify.js'
$env:SETUP_HOOKS_PATH = $hooksPath
$env:SETUP_NOTIFY_SCRIPT = $notifyScript

$hookJs = @'
const fs = require('fs');
const path = require('path');
const hooksPath = process.env.SETUP_HOOKS_PATH;
const notifyScript = process.env.SETUP_NOTIFY_SCRIPT;
const dir = path.dirname(hooksPath);
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
let data = {};
if (fs.existsSync(hooksPath)) {
  try {
    data = JSON.parse(fs.readFileSync(hooksPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (_) {
    data = {};
  }
}
const q = String.fromCharCode(34);
const cmd = 'node ' + q + notifyScript + q;
data['feishu-project-notify'] = {
  PreInvocation: [{ command: cmd }],
  Stop: [{ command: cmd }],
};
fs.writeFileSync(hooksPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
console.log('GLOBAL_HOOKS_UPDATED=' + hooksPath);
'@
$hookJs | & node
if ($LASTEXITCODE -ne 0) { throw '更新全局 hooks.json 失败。' }
Remove-Item Env:SETUP_HOOKS_PATH, Env:SETUP_NOTIFY_SCRIPT -ErrorAction SilentlyContinue

# 步骤 6：开机自启与可选下载 10RemoteHub 安装包
Write-Output ''
Write-Output '[6/7] 配置开机自启与可选遥控器软件...'
$doAutoStart = $EnableAutoStart.IsPresent
if ((-not $doAutoStart) -and (-not $NonInteractive)) {
    $autoAns = Read-Host '是否将 AntigravityFocusNav 设为本机开机自动启动？(Y/n，默认 Y)'
    if ($autoAns -notin @('n', 'N', 'no', 'NO')) { $doAutoStart = $true }
}
if ($doAutoStart) {
    $runReg = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $exePath = Join-Path $root 'AntigravityFocusNav.exe'
    Set-ItemProperty -Path $runReg -Name 'AntigravityFocusNav' -Value ('"' + $exePath + '"')
    Write-Output 'AUTOSTART_ENABLED=OK'
}

if ($InstallRemoteHub) {
    $vendorDir = Join-Path $root 'vendor\10RemoteHub'
    $bundledFile = Get-ChildItem -Path $vendorDir -Filter '10RemoteHub-*-win-x64-Setup.exe' -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
    $bundledVer = [version]'0.0.0'
    if ($bundledFile -and ($bundledFile.Name -match '10RemoteHub-(\d+\.\d+\.\d+)-win-x64-Setup\.exe')) {
        $bundledVer = [version]$Matches[1]
    }

    $chosenInstaller = ''
    $upstreamVer = $null
    $upstreamTag = ''

    # 优先检测上游 GitHub Releases 最新版本；有比仓库内置版本更新的正式版时优先下载，否则或上游不可用时直接用仓库备份
    try {
        $resp = Invoke-WebRequest -Uri 'https://github.com/yizhixiaoheigou/10RemoteHub/releases/latest' -MaximumRedirection 5 -UseBasicParsing -TimeoutSec 10
        $finalUrl = $resp.BaseResponse.ResponseUri.AbsoluteUri
        if ($finalUrl -match '/releases/tag/v?(\d+\.\d+\.\d+)$') {
            $upstreamVer = [version]$Matches[1]
            $upstreamTag = $Matches[1]
            Write-Output ("REMOTEHUB_UPSTREAM_VERSION=v" + $upstreamTag + " | BUNDLED_VERSION=v" + $bundledVer.ToString())
        }
    } catch {
        Write-Output 'REMOTEHUB_UPSTREAM_UNREACHABLE=将直接回退使用仓库内置备份版本'
    }

    if ($upstreamVer -and ($upstreamVer -gt $bundledVer)) {
        $dlFile = Join-Path $env:USERPROFILE ("Downloads\10RemoteHub-" + $upstreamTag + "-win-x64-Setup.exe")
        Write-Output ("发现上游更新版本 v" + $upstreamTag + "，正在优先下载...")
        $urls = @(
            ("https://github.com/yizhixiaoheigou/10RemoteHub/releases/download/v" + $upstreamTag + "/10RemoteHub-" + $upstreamTag + "-win-x64-Setup.exe"),
            ("https://gh-proxy.com/https://github.com/yizhixiaoheigou/10RemoteHub/releases/download/v" + $upstreamTag + "/10RemoteHub-" + $upstreamTag + "-win-x64-Setup.exe")
        )
        foreach ($u in $urls) {
            try {
                Invoke-WebRequest -Uri $u -OutFile $dlFile -UseBasicParsing -TimeoutSec 60
                if ((Test-Path $dlFile) -and ((Get-Item $dlFile).Length -gt 1000000)) {
                    $chosenInstaller = $dlFile
                    Write-Output ('REMOTEHUB_DOWNLOADED_LATEST=' + $dlFile)
                    break
                }
            } catch {}
        }
    }

    if (-not $chosenInstaller) {
        if ($bundledFile -and (Test-Path $bundledFile.FullName)) {
            $chosenInstaller = $bundledFile.FullName
            Write-Output ('REMOTEHUB_USING_REPO_BACKUP=' + $chosenInstaller)
        } else {
            Write-Output 'REMOTEHUB_INSTALLER_WARN=上游下载失败且未找到仓库内置备份，请手动安装 10RemoteHub。'
        }
    }

    if ($chosenInstaller -and (Test-Path $chosenInstaller)) {
        Start-Process -FilePath $chosenInstaller -Wait
        Write-Output 'REMOTEHUB_INSTALLER_FINISHED=OK'
    }
}

# 自动查找本机已安装的 10remotehub-cli.exe，并将仓库内置的 0416:0602 模板导入为默认首选遥控器方案（已存在则自动跳过）
$templatePath = Join-Path $root 'vendor\10RemoteHub\remote-template-0416-0602.json'
if (Test-Path $templatePath) {
    $rhCli = $null
    $cmdCli = Get-Command '10remotehub-cli.exe' -ErrorAction SilentlyContinue
    if ($cmdCli) {
        $rhCli = $cmdCli.Source
    } else {
        $candidates = @(
            'C:\Program Files\10RemoteHub\10remotehub-cli.exe',
            'C:\Program Files (x86)\10RemoteHub\10remotehub-cli.exe',
            (Join-Path $env:LOCALAPPDATA 'Programs\10RemoteHub\10remotehub-cli.exe'),
            (Join-Path $env:LOCALAPPDATA '10RemoteHub\10remotehub-cli.exe'),
            'D:\10RemoteHub\10remotehub-cli.exe',
            'E:\10RemoteHub\10remotehub-cli.exe',
            'F:\10RemoteHub\10remotehub-cli.exe'
        )
        foreach ($cand in $candidates) {
            if (Test-Path $cand) { $rhCli = $cand; break }
        }
    }

    if ($rhCli) {
        $existingList = (& $rhCli --json remotes list 2>$null | Out-String)
        if ($existingList -match '0416:0602' -or $existingList -match 'remote-1798299603888') {
            Write-Output 'REMOTEHUB_TEMPLATE_STATUS=ALREADY_EXISTS_SKIPPED'
        } else {
            & $rhCli --json config import-backup --file $templatePath
            if ($LASTEXITCODE -eq 0) {
                Write-Output 'REMOTEHUB_TEMPLATE_IMPORTED=OK'
            } else {
                Write-Output 'REMOTEHUB_TEMPLATE_IMPORT_WARN=自动导入失败，请在 10RemoteHub 界面手动导入 vendor\10RemoteHub\remote-template-0416-0602.json'
            }
        }
    } elseif ($ImportRemoteTemplate) {
        Write-Output 'REMOTEHUB_CLI_NOT_FOUND=未检测到 10remotehub-cli.exe，请先完成 10RemoteHub 安装后再导入模板。'
    }
}

# 步骤 7：执行全套离线自测并脱离终端启动桌面伴侣与飞书长连接
Write-Output ''
Write-Output '[7/7] 运行全项目离线自测并启动常驻服务...'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'run-tests.ps1')
if ($LASTEXITCODE -ne 0) { throw '离线自测未通过，请根据上方提示排查后再启动。' }

if (-not $SkipLaunch) {
    Start-Process -FilePath 'explorer.exe' -ArgumentList (Join-Path $root 'AntigravityFocusNav.exe')
    Start-Sleep -Seconds 3
    Write-Output 'COMPANION_LAUNCHED=OK'
}

Write-Output ''
Write-Output '====================================================='
Write-Output 'SETUP_NEW_PC_COMPLETED'
Write-Output '====================================================='
