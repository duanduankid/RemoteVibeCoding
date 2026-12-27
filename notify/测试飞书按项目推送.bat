@echo off
chcp 65001 >nul
echo 正在检测飞书机器人所在群聊并发送按项目分组测试消息...
node "%~dp0feishu-notify.js" --test
echo.
pause
