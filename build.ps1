# 使用系统自带 .NET Framework 64 位编译器构建左侧框选导航原型
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$src = Join-Path $root 'src\AntigravityFocusNav.cs'
$outExe = Join-Path $root 'AntigravityFocusNav.exe'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not (Test-Path $csc)) {
    throw "未找到 64 位 C# 编译器: $csc"
}

$wpfDir = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF'
$refs = @(
    'System.dll',
    'System.Core.dll',
    'System.Drawing.dll',
    'System.Windows.Forms.dll',
    (Join-Path $wpfDir 'UIAutomationClient.dll'),
    (Join-Path $wpfDir 'UIAutomationTypes.dll'),
    (Join-Path $wpfDir 'WindowsBase.dll')
)

# 如果旧原型进程正在运行，先优雅关闭以便覆盖生成新的可执行文件
Get-Process -Name 'AntigravityFocusNav' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 200

$argsList = @(
    '/nologo',
    '/target:winexe',
    '/platform:x64',
    '/optimize+',
    '/utf8output',
    '/codepage:65001',
    "/out:$outExe"
)
foreach ($r in $refs) {
    $argsList += "/reference:$r"
}
$argsList += $src

& $csc @argsList
if ($LASTEXITCODE -ne 0) {
    throw "编译失败，退出码: $LASTEXITCODE"
}

Write-Output "BUILD_OK=$outExe"
