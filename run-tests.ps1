# 全项目自动化测试脚本：覆盖编译构建、框选导航只读自检、飞书离线自测、Hook 契约与可选实机推送
param(
    [switch]$LiveFeishu
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Output '========================================='
Write-Output '1/4 编译 AntigravityFocusNav.exe'
Write-Output '========================================='
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'build.ps1')
if ($LASTEXITCODE -ne 0) { throw '编译失败' }

Write-Output '========================================='
Write-Output '2/4 运行左侧框选导航只读自检 (--self-test)'
Write-Output '========================================='
$tmpOut = Join-Path $root 'selftest.tmp.log'
$tmpErr = Join-Path $root 'selftest.err.log'
$p = Start-Process -FilePath (Join-Path $root 'AntigravityFocusNav.exe') -ArgumentList '--self-test' -NoNewWindow -Wait -PassThru -RedirectStandardOutput $tmpOut -RedirectStandardError $tmpErr
Get-Content $tmpOut -Encoding UTF8
$errText = Get-Content $tmpErr -Raw -ErrorAction SilentlyContinue
Remove-Item $tmpOut, $tmpErr -Force -ErrorAction SilentlyContinue
if ($errText) { Write-Output ("STDERR=" + $errText) }
if ($p.ExitCode -ne 0) { throw "AntigravityFocusNav 自检失败，退出码=$($p.ExitCode)" }

Write-Output '========================================='
Write-Output '3/4 运行飞书推送与图片暂存桥接全路径离线自测'
Write-Output '========================================='
$feishuScript = Join-Path $root 'notify\feishu-notify.js'
& node $feishuScript --self-test
if ($LASTEXITCODE -ne 0) { throw '飞书通知离线自测失败' }
$bridgeScript = Join-Path $root 'notify\feishu-bridge.js'
& node $bridgeScript --self-test
if ($LASTEXITCODE -ne 0) { throw '飞书桥接图片暂存离线自测失败' }
$agentScript = Join-Path $root 'notify\hub-agent.js'
if (Test-Path $agentScript) {
    & node $agentScript --self-test
    if ($LASTEXITCODE -ne 0) { throw 'Hub Agent 离线自测失败' }
}
$hubServerScript = Join-Path $root 'hub\hub-server.js'
if ((Test-Path $hubServerScript) -and (Test-Path (Join-Path $root 'hub\node_modules\ws'))) {
    & node $hubServerScript --self-test
    if ($LASTEXITCODE -ne 0) { throw 'Hub Server 离线自测失败' }
}

Write-Output '========================================='
Write-Output '4/4 校验全局 hooks.json、agy CLI 与飞书长连接桥接状态'
Write-Output '========================================='
$hooksPath = Join-Path $env:USERPROFILE '.gemini\config\hooks.json'
if (-not (Test-Path $hooksPath)) { throw "未找到全局 hooks.json: $hooksPath" }
$hooksJson = Get-Content $hooksPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($null -eq $hooksJson.'feishu-project-notify') { throw 'hooks.json 缺少 feishu-project-notify 节点' }
Write-Output ("GLOBAL_HOOK_OK=" + $hooksJson.'feishu-project-notify'.Stop[0].command)

$cfgPath = Join-Path $root 'notify\feishu-config.json'
$cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$secretOk = ([string]$cfg.appSecret).Trim().Length -gt 8 -and (-not ([string]$cfg.appSecret).Contains('填入'))
$hubEnabled = ($null -ne $cfg.hub) -and ($cfg.hub.enabled -eq $true)
Write-Output ("FEISHU_CONFIG_STATUS: mode=$($cfg.mode) enabled=$($cfg.enabled) secretReady=$secretOk ownerReady=$([string]$cfg.ownerOpenId -like 'ou_*') hubEnabled=$hubEnabled")

$agyPath = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
if (Test-Path $agyPath) {
    Write-Output ("AGY_CLI_VERSION=" + (& $agyPath --version))
} else {
    Write-Output 'AGY_CLI_STATUS=NOT_INSTALLED (桌面端直连模式无需安装 agy CLI)'
}

$rhBackup = Get-ChildItem -Path (Join-Path $root 'vendor\10RemoteHub') -Filter '10RemoteHub-*-win-x64-Setup.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $rhBackup -or $rhBackup.Length -lt 1000000) { throw '缺少仓库内置 10RemoteHub 安装包备份 (vendor\10RemoteHub)' }
Write-Output ("REMOTEHUB_BACKUP_OK=" + $rhBackup.Name)

$rhTpl = Join-Path $root 'vendor\10RemoteHub\remote-template-0416-0602.json'
if (-not (Test-Path $rhTpl)) { throw "缺少默认遥控器模板: $rhTpl" }
$rhTplJson = Get-Content $rhTpl -Raw -Encoding UTF8 | ConvertFrom-Json
if ($rhTplJson.format -ne '10remotehub.backup.v1' -or $rhTplJson.remotes.Count -lt 1) { throw '默认遥控器模板格式校验失败' }
Write-Output ("REMOTEHUB_TEMPLATE_OK=" + $rhTplJson.remotes[0].name + " (buttons=" + $rhTplJson.remotes[0].profiles[0].buttons.Count + ")")

if ($LiveFeishu) {
    Write-Output '========================================='
    Write-Output '附加项：执行飞书独立项目群自动建群与极简全文卡片实测 (--test)'
    Write-Output '========================================='
    & node $feishuScript --test
    if ($LASTEXITCODE -ne 0) { throw '飞书实机测试失败' }
}

Write-Output 'ALL_PROJECT_TESTS_PASSED'
