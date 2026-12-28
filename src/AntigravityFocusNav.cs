using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;
using Microsoft.Win32;

namespace RemoteVibeCoding
{
    // 提供轻量级本地运行日志，仅记录热键注册与框选触发状态，不记录对话隐私内容
    internal static class AppLog
    {
        private static readonly string LogPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runtime.log");

        public static void Write(string message)
        {
            try
            {
                string line = string.Format("[{0:HH:mm:ss.fff}] {1}{2}", DateTime.Now, message, Environment.NewLine);
                File.AppendAllText(LogPath, line, Encoding.UTF8);
            }
            catch
            {
                // 忽略日志写入冲突，不影响主功能运行
            }
        }

        public static void Reset()
        {
            try
            {
                File.WriteAllText(LogPath, string.Empty, Encoding.UTF8);
            }
            catch
            {
                // 忽略日志文件重置异常
            }
        }
    }

    // 定义侧边栏中单个可框选的界面元素信息
    internal sealed class NavItem
    {
        public string Name;
        public string ControlTypeName;
        public Rectangle Bounds;
        public Point ClickPoint;
        public bool KeepOpenAfterClick;
        public bool IsProjectRow;
    }

    // 定义侧边栏中的一行元素，支持上下切行、左右切换同行辅助按钮
    internal sealed class NavRow
    {
        public int AnchorTop;
        public List<NavItem> Items = new List<NavItem>();
    }

    // 封装系统级无障碍查询、窗口安全校验、分层透明绘制、低级键盘钩子及鼠标输入接口
    internal static class NativeMethods
    {
        public const int WM_HOTKEY = 0x0312;
        public const int WM_KEYDOWN = 0x0100;
        public const int WM_KEYUP = 0x0101;
        public const int WM_SYSKEYDOWN = 0x0104;
        public const int WM_SYSKEYUP = 0x0105;

        public const int WH_KEYBOARD_LL = 13;

        public const uint MOD_ALT = 0x0001;
        public const uint MOD_CONTROL = 0x0002;
        public const uint MOD_NOREPEAT = 0x4000;

        public const int WS_EX_TRANSPARENT = 0x00000020;
        public const int WS_EX_TOOLWINDOW = 0x00000080;
        public const int WS_EX_TOPMOST = 0x00000008;
        public const int WS_EX_LAYERED = 0x00080000;
        public const int WS_EX_NOACTIVATE = 0x08000000;

        public const int SW_HIDE = 0;
        public const int SW_SHOWNOACTIVATE = 4;
        public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        public const uint SWP_NOSIZE = 0x0001;
        public const uint SWP_NOMOVE = 0x0002;
        public const uint SWP_NOACTIVATE = 0x0010;
        public const uint SWP_SHOWWINDOW = 0x0040;

        public const byte AC_SRC_OVER = 0x00;
        public const byte AC_SRC_ALPHA = 0x01;
        public const int ULW_ALPHA = 0x02;

        public const uint INPUT_MOUSE = 0;
        public const uint INPUT_KEYBOARD = 1;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const ushort VK_CONTROL = 0x11;
        public const ushort VK_B_KEY = 0x42;
        public const ushort VK_D_KEY = 0x44;
        public const ushort VK_L_KEY = 0x4C;
        public const ushort VK_V_KEY = 0x56;
        public const ushort VK_RETURN_KEY = 0x0D;
        public const int SW_RESTORE = 9;
        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;

        public delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct KBDLLHOOKSTRUCT
        {
            public uint vkCode;
            public uint scanCode;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT
        {
            public uint type;
            public INPUTUNION u;
        }

        [StructLayout(LayoutKind.Explicit)]
        public struct INPUTUNION
        {
            [FieldOffset(0)]
            public MOUSEINPUT mi;
            [FieldOffset(0)]
            public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int x;
            public int y;
            public POINT(int x, int y) { this.x = x; this.y = y; }
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SIZE
        {
            public int cx;
            public int cy;
            public SIZE(int cx, int cy) { this.cx = cx; this.cy = cy; }
        }

        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        public struct BLENDFUNCTION
        {
            public byte BlendOp;
            public byte BlendFlags;
            public byte SourceConstantAlpha;
            public byte AlphaFormat;
        }

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AttachConsole(int dwProcessId);

        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        public static extern IntPtr GetModuleHandle(string lpModuleName);

        [DllImport("user32.dll")]
        public static extern bool SetCursorPos(int x, int y);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool CloseDesktop(IntPtr hDesktop);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        // 读取指定窗口的实时标题，避免 Process.MainWindowTitle 缓存延迟
        public static string ReadWindowTitle(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero) return string.Empty;
            StringBuilder sb = new StringBuilder(512);
            int len = GetWindowText(hWnd, sb, sb.Capacity);
            return len > 0 ? sb.ToString() : string.Empty;
        }

        [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
        public static extern bool UpdateLayeredWindow(
            IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize,
            IntPtr hdcSrc, ref POINT pptSrc, int crKey, ref BLENDFUNCTION pblend, int dwFlags);

        [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
        public static extern IntPtr GetDC(IntPtr hWnd);

        [DllImport("user32.dll", ExactSpelling = true)]
        public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

        [DllImport("gdi32.dll", ExactSpelling = true, SetLastError = true)]
        public static extern IntPtr CreateCompatibleDC(IntPtr hDC);

        [DllImport("gdi32.dll", ExactSpelling = true, SetLastError = true)]
        public static extern bool DeleteDC(IntPtr hdc);

        [DllImport("gdi32.dll", ExactSpelling = true)]
        public static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);

        [DllImport("gdi32.dll", ExactSpelling = true, SetLastError = true)]
        public static extern bool DeleteObject(IntPtr hObject);

        [DllImport("oleacc.dll")]
        public static extern int AccessibleObjectFromWindow(
            IntPtr hwnd,
            uint dwId,
            ref Guid riid,
            [MarshalAs(UnmanagedType.IUnknown)] out object ppvObject
        );

        // 启用高 DPI 感知，确保屏幕物理坐标与无障碍控件坐标精确一致
        public static void EnablePerMonitorDpi()
        {
            try
            {
                // -4 表示 DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
                if (!SetProcessDpiAwarenessContext(new IntPtr(-4)))
                {
                    SetProcessDPIAware();
                }
            }
            catch
            {
                try { SetProcessDPIAware(); } catch { }
            }
        }

        // 获取指定窗口句柄所属的进程名称，用于严格限定仅对 Antigravity 生效
        public static string GetProcessNameByWindow(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return string.Empty;
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pid == 0) return string.Empty;
            try
            {
                using (Process p = Process.GetProcessById((int)pid))
                {
                    return p.ProcessName ?? string.Empty;
                }
            }
            catch
            {
                return string.Empty;
            }
        }

        // 严格安全边界判断：仅允许进程名精确匹配 Antigravity，严禁扫描微信或其他软件
        public static bool IsAllowedTargetProcess(string processName)
        {
            return string.Equals(processName, "Antigravity", StringComparison.OrdinalIgnoreCase);
        }

        // 向已校验的 Antigravity 窗口发起标准只读无障碍查询，唤醒渲染进程的无障碍树
        public static void WakeAccessibilityReadOnly(IntPtr hwnd)
        {
            try
            {
                Guid iidAccessible = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71");
                object accObj;
                AccessibleObjectFromWindow(hwnd, 0xFFFFFFFCu, ref iidAccessible, out accObj);
            }
            catch
            {
                // 忽略单次无障碍探测异常，由后续 UIA 查询结果兜底
            }
        }

        // 将鼠标指针移动到目标坐标并发送微位移事件，触发 Antigravity 原生悬停高亮及归档按钮显示
        public static void HoverAt(Point pt)
        {
            SetCursorPos(pt.X, pt.Y);

            INPUT[] inputs = new INPUT[2];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].u.mi.dwFlags = MOUSEEVENTF_MOVE;
            inputs[0].u.mi.dx = 1;
            inputs[0].u.mi.dy = 0;

            inputs[1].type = INPUT_MOUSE;
            inputs[1].u.mi.dwFlags = MOUSEEVENTF_MOVE;
            inputs[1].u.mi.dx = -1;
            inputs[1].u.mi.dy = 0;

            SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        // 在指定屏幕像素点执行一次标准鼠标左键单击
        public static void ClickAt(Point pt)
        {
            SetCursorPos(pt.X, pt.Y);
            Thread.Sleep(25);

            INPUT[] inputs = new INPUT[2];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].u.mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
            inputs[1].type = INPUT_MOUSE;
            inputs[1].u.mi.dwFlags = MOUSEEVENTF_LEFTUP;

            SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        // 在指定位置发送一次鼠标滚轮事件，用于滚动左侧长列表
        public static void ScrollAt(Point pt, int delta)
        {
            SetCursorPos(pt.X, pt.Y);
            Thread.Sleep(15);

            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].u.mi.dwFlags = MOUSEEVENTF_WHEEL;
            inputs[0].u.mi.mouseData = unchecked((uint)delta);

            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        // 发送 Antigravity 官方聚焦消息框快捷键 Ctrl+L，在不移动鼠标的前提下释放左侧边栏焦点
        public static void SendCtrlL()
        {
            SendCtrlCombo(VK_L_KEY);
        }

        // 发送 Antigravity 官方切换侧边栏快捷键 Ctrl+B，用于在边栏收起时自动展开
        public static void SendCtrlB()
        {
            SendCtrlCombo(VK_B_KEY);
        }

        // 发送 Antigravity 官方取消当前响应快捷键 Ctrl+D
        public static void SendCtrlD()
        {
            SendCtrlCombo(VK_D_KEY);
        }

        // 发送粘贴快捷键 Ctrl+V
        public static void SendCtrlV()
        {
            SendCtrlCombo(VK_V_KEY);
        }

        // 发送单次按键（例如 Enter）
        public static void SendSingleKey(ushort vkKey)
        {
            INPUT[] inputs = new INPUT[2];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].u.ki.wVk = vkKey;

            inputs[1].type = INPUT_KEYBOARD;
            inputs[1].u.ki.wVk = vkKey;
            inputs[1].u.ki.dwFlags = KEYEVENTF_KEYUP;

            SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        // 检测当前 Windows 桌面是否处于锁屏状态
        public static bool IsWorkstationLocked()
        {
            IntPtr hDesktop = OpenInputDesktop(0, false, 0x0100);
            if (hDesktop == IntPtr.Zero)
            {
                return true;
            }
            CloseDesktop(hDesktop);

            IntPtr fg = GetForegroundWindow();
            string proc = GetProcessNameByWindow(fg);
            if (string.Equals(proc, "LockApp", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(proc, "LogonUI", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            return false;
        }

        // 发送 Ctrl + 指定按键组合键
        private static void SendCtrlCombo(ushort vkKey)
        {
            INPUT[] inputs = new INPUT[4];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].u.ki.wVk = VK_CONTROL;

            inputs[1].type = INPUT_KEYBOARD;
            inputs[1].u.ki.wVk = vkKey;

            inputs[2].type = INPUT_KEYBOARD;
            inputs[2].u.ki.wVk = vkKey;
            inputs[2].u.ki.dwFlags = KEYEVENTF_KEYUP;

            inputs[3].type = INPUT_KEYBOARD;
            inputs[3].u.ki.wVk = VK_CONTROL;
            inputs[3].u.ki.dwFlags = KEYEVENTF_KEYUP;

            SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        }
    }

    // 负责从 Antigravity 窗口只读扫描左侧边栏节点并整理为行/列导航结构
    internal static class SidebarScanner
    {
        public sealed class ScanResult
        {
            public bool SidebarFound;
            public Rectangle WindowBounds;
            public Rectangle SidebarBounds;
            public List<NavRow> Rows = new List<NavRow>();
        }

        // 扫描指定 Antigravity 窗口句柄的左侧边栏可见导航项
        public static ScanResult Scan(IntPtr hwnd)
        {
            string procName = NativeMethods.GetProcessNameByWindow(hwnd);
            if (!NativeMethods.IsAllowedTargetProcess(procName))
            {
                return null;
            }

            NativeMethods.WakeAccessibilityReadOnly(hwnd);
            ScanResult result = ScanInternal(hwnd);

            // 首次唤醒无障碍树可能需要约两百毫秒展开子节点，若未读到边栏则短暂等待后重试一次
            if (result == null || result.Rows.Count == 0)
            {
                Thread.Sleep(260);
                result = ScanInternal(hwnd);
            }

            return result;
        }

        // 执行单次 UIA 只读树遍历与行列聚合
        private static ScanResult ScanInternal(IntPtr hwnd)
        {
            AutomationElement root = AutomationElement.FromHandle(hwnd);
            if (root == null) return null;

            System.Windows.Rect wr = root.Current.BoundingRectangle;
            if (wr.IsEmpty || wr.Width <= 0 || wr.Height <= 0) return null;

            Rectangle winRect = new Rectangle((int)wr.Left, (int)wr.Top, (int)wr.Width, (int)wr.Height);

            Condition sidebarCond = new OrCondition(
                new PropertyCondition(AutomationElement.NameProperty, "边栏"),
                new PropertyCondition(AutomationElement.NameProperty, "Sidebar")
            );
            AutomationElement sidebar = root.FindFirst(TreeScope.Descendants, sidebarCond);

            if (sidebar == null)
            {
                // 侧边栏处于折叠隐藏状态，不误扫主对话区元素
                return new ScanResult
                {
                    SidebarFound = false,
                    WindowBounds = winRect,
                    SidebarBounds = Rectangle.Empty,
                    Rows = new List<NavRow>()
                };
            }

            System.Windows.Rect sr = sidebar.Current.BoundingRectangle;
            Rectangle sbRect = new Rectangle((int)sr.Left, (int)sr.Top, (int)sr.Width, (int)sr.Height);
            AutomationElement searchRoot = sidebar;

            Condition typeCond = new OrCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Hyperlink),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TreeItem)
            );

            AutomationElementCollection found = searchRoot.FindAll(TreeScope.Descendants, typeCond);
            List<NavItem> visibleItems = new List<NavItem>();

            int maxRight = sbRect.Right + 16;
            int minTop = Math.Max(winRect.Top + 20, sbRect.Top + 10);
            int maxBottom = Math.Min(winRect.Bottom - 2, sbRect.Bottom + 4);

            for (int i = 0; i < found.Count; i++)
            {
                AutomationElement el = found[i];
                try
                {
                    if (el.Current.IsOffscreen) continue;
                    string rawName = el.Current.Name;
                    if (string.IsNullOrWhiteSpace(rawName)) continue;

                    System.Windows.Rect br = el.Current.BoundingRectangle;
                    if (br.IsEmpty || br.Width < 14 || br.Height < 14) continue;
                    if (br.Left < sbRect.Left - 8 || br.Right > maxRight) continue;
                    if (br.Top < minTop || br.Bottom > maxBottom) continue;

                    string cleanName = string.Join(" ", rawName.Split(new[] { '\r', '\n', '\t' }, StringSplitOptions.RemoveEmptyEntries)).Trim();
                    string ctName = el.Current.ControlType.ProgrammaticName.Replace("ControlType.", "");
                    Rectangle rect = new Rectangle((int)br.Left, (int)br.Top, (int)br.Width, (int)br.Height);

                    // 去重：跳过与已收集项几乎完全重合的重复节点
                    bool duplicate = visibleItems.Any(existing =>
                        Math.Abs(existing.Bounds.Left - rect.Left) <= 4 &&
                        Math.Abs(existing.Bounds.Top - rect.Top) <= 4 &&
                        Math.Abs(existing.Bounds.Width - rect.Width) <= 6 &&
                        Math.Abs(existing.Bounds.Height - rect.Height) <= 6);
                    if (duplicate) continue;

                    // 识别是否为项目标题行（支持 PageUp/PageDown 快速跨项目跳转）
                    bool isProject = string.Equals(ctName, "Button", StringComparison.OrdinalIgnoreCase) &&
                                     (cleanName.Contains("这台电脑") || cleanName.Contains("This computer"));

                    // 判断是否为展开/折叠项目分组的按钮，点击后保留选框方便继续选择展开的子对话
                    bool keepOpen = isProject ||
                                    (string.Equals(ctName, "Button", StringComparison.OrdinalIgnoreCase) &&
                                     (cleanName == "项目" ||
                                      cleanName == "Projects" ||
                                      cleanName == "已固定" ||
                                      cleanName == "对话"));

                    visibleItems.Add(new NavItem
                    {
                        Name = cleanName,
                        ControlTypeName = ctName,
                        Bounds = rect,
                        ClickPoint = new Point(rect.Left + rect.Width / 2, rect.Top + rect.Height / 2),
                        KeepOpenAfterClick = keepOpen,
                        IsProjectRow = isProject
                    });
                }
                catch
                {
                    // 跳过遍历过程中状态已变化的瞬态控件节点
                }
            }

            // 过滤被吸顶分组标题（如“项目”）遮挡住上半部分的残留半行，避免框选到不可见区域
            NavItem stickyProjectHeader = visibleItems.FirstOrDefault(it =>
                (it.Name == "项目" || it.Name == "Projects") && it.Bounds.Height <= 24);
            if (stickyProjectHeader != null)
            {
                int headerTop = stickyProjectHeader.Bounds.Top;
                int headerBottom = stickyProjectHeader.Bounds.Bottom;
                visibleItems.RemoveAll(it =>
                    it != stickyProjectHeader &&
                    it.Name != "创建新项目" &&
                    it.Bounds.Top < headerBottom &&
                    it.Bounds.Bottom > headerTop - 2 &&
                    it.Bounds.Top > 125);
            }

            // 按屏幕纵坐标从上到下排序并聚合为行
            visibleItems.Sort((a, b) =>
            {
                int cmpY = a.Bounds.Top.CompareTo(b.Bounds.Top);
                return cmpY != 0 ? cmpY : a.Bounds.Left.CompareTo(b.Bounds.Left);
            });

            List<NavRow> rows = new List<NavRow>();
            foreach (NavItem item in visibleItems)
            {
                NavRow targetRow = null;
                foreach (NavRow r in rows)
                {
                    if (Math.Abs(item.Bounds.Top - r.AnchorTop) <= 10)
                    {
                        targetRow = r;
                        break;
                    }
                }

                if (targetRow == null)
                {
                    targetRow = new NavRow { AnchorTop = item.Bounds.Top };
                    rows.Add(targetRow);
                }
                targetRow.Items.Add(item);
            }

            // 整理每一行的列顺序并计算防误触的安全点击坐标
            foreach (NavRow row in rows)
            {
                row.Items.Sort((a, b) => a.Bounds.Left.CompareTo(b.Bounds.Left));
                if (row.Items.Count > 1)
                {
                    NavItem primary = row.Items[0];
                    NavItem firstRightBtn = row.Items[1];
                    // 当主项右侧区域覆盖着辅助小图标时，将主项点击点向左偏移至安全文字区域
                    if (primary.Bounds.Right > firstRightBtn.Bounds.Left - 4)
                    {
                        int safeSpan = Math.Max(20, firstRightBtn.Bounds.Left - primary.Bounds.Left - 8);
                        int safeX = primary.Bounds.Left + Math.Min(safeSpan / 2, 72);
                        primary.ClickPoint = new Point(safeX, primary.Bounds.Top + primary.Bounds.Height / 2);
                    }
                }
            }

            return new ScanResult
            {
                SidebarFound = true,
                WindowBounds = winRect,
                SidebarBounds = sbRect,
                Rows = rows
            };
        }
    }

    // 使用 32 位透明分层窗口绘制与界面主题自然融合的柔和圆角细选框，无文字、无锯齿、不抢焦点
    internal sealed class HighlightBoxForm : Form
    {
        private bool _isShown;

        public HighlightBoxForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            MinimumSize = new Size(1, 1);
            ShowInTaskbar = false;
            TopMost = true;
        }

        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= NativeMethods.WS_EX_LAYERED
                            | NativeMethods.WS_EX_TRANSPARENT
                            | NativeMethods.WS_EX_TOOLWINDOW
                            | NativeMethods.WS_EX_TOPMOST
                            | NativeMethods.WS_EX_NOACTIVATE;
                return cp;
            }
        }

        // 将柔和圆角轮廓精确贴合到目标控件边缘，与原生浅灰悬停底色自然融合
        public void ShowAround(Rectangle targetBounds)
        {
            if (!IsHandleCreated)
            {
                CreateHandle();
            }

            int x = targetBounds.Left - 1;
            int y = targetBounds.Top - 1;
            int w = Math.Max(14, targetBounds.Width + 2);
            int h = Math.Max(14, targetBounds.Height + 2);
            int radius = Math.Min(7, Math.Min(w, h) / 3);

            using (Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppPArgb))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);

                using (GraphicsPath path = CreateRoundedRectPath(new RectangleF(1.0f, 1.0f, w - 2.5f, h - 2.5f), radius))
                using (Pen softBorder = new Pen(Color.FromArgb(148, 128, 134, 144), 1.5f))
                {
                    g.DrawPath(softBorder, path);
                }

                ApplyLayeredBitmap(bmp, x, y);
            }

            if (!_isShown)
            {
                NativeMethods.ShowWindow(Handle, NativeMethods.SW_SHOWNOACTIVATE);
                _isShown = true;
            }
            NativeMethods.SetWindowPos(
                Handle,
                NativeMethods.HWND_TOPMOST,
                0, 0, 0, 0,
                NativeMethods.SWP_NOMOVE | NativeMethods.SWP_NOSIZE | NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_SHOWWINDOW);
        }

        // 隐藏高亮选框窗口
        public void HideOverlay()
        {
            if (IsHandleCreated && _isShown)
            {
                NativeMethods.ShowWindow(Handle, NativeMethods.SW_HIDE);
                _isShown = false;
            }
        }

        // 将带 Alpha 通道的位图提交到分层窗口，实现平滑抗锯齿圆角
        private void ApplyLayeredBitmap(Bitmap bitmap, int left, int top)
        {
            IntPtr screenDc = NativeMethods.GetDC(IntPtr.Zero);
            IntPtr memDc = NativeMethods.CreateCompatibleDC(screenDc);
            IntPtr hBitmap = IntPtr.Zero;
            IntPtr oldBitmap = IntPtr.Zero;

            try
            {
                hBitmap = bitmap.GetHbitmap(Color.FromArgb(0));
                oldBitmap = NativeMethods.SelectObject(memDc, hBitmap);

                NativeMethods.SIZE size = new NativeMethods.SIZE(bitmap.Width, bitmap.Height);
                NativeMethods.POINT pointSource = new NativeMethods.POINT(0, 0);
                NativeMethods.POINT topPos = new NativeMethods.POINT(left, top);
                NativeMethods.BLENDFUNCTION blend = new NativeMethods.BLENDFUNCTION
                {
                    BlendOp = NativeMethods.AC_SRC_OVER,
                    BlendFlags = 0,
                    SourceConstantAlpha = 255,
                    AlphaFormat = NativeMethods.AC_SRC_ALPHA
                };

                NativeMethods.UpdateLayeredWindow(
                    Handle, screenDc, ref topPos, ref size,
                    memDc, ref pointSource, 0, ref blend, NativeMethods.ULW_ALPHA);
            }
            finally
            {
                if (oldBitmap != IntPtr.Zero) NativeMethods.SelectObject(memDc, oldBitmap);
                if (hBitmap != IntPtr.Zero) NativeMethods.DeleteObject(hBitmap);
                NativeMethods.DeleteDC(memDc);
                NativeMethods.ReleaseDC(IntPtr.Zero, screenDc);
            }
        }

        // 构造圆角矩形绘图路径
        private static GraphicsPath CreateRoundedRectPath(RectangleF rect, float radius)
        {
            GraphicsPath path = new GraphicsPath();
            float d = radius * 2.0f;
            path.AddArc(rect.Left, rect.Top, d, d, 180, 90);
            path.AddArc(rect.Right - d, rect.Top, d, d, 270, 90);
            path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
            path.AddArc(rect.Left, rect.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }

    // 主控制器：管理全局触发热键、选框状态、临时键盘钩子与托盘图标
    internal sealed class FocusNavController : Form
    {
        private const int HOTKEY_ID_ALT_Q = 0x4C01;
        private const int HOTKEY_ID_CTRL_ALT_G = 0x4C02;
        private const uint VK_Q = 0x51;
        private const uint VK_G = 0x47;

        private readonly HighlightBoxForm _boxForm;
        private readonly NotifyIcon _trayIcon;
        private readonly ToolStripMenuItem _feishuToggleMenuItem;
        private readonly ToolStripMenuItem _bridgeToggleMenuItem;
        private readonly ToolStripMenuItem _autoStartMenuItem;
        private readonly System.Windows.Forms.Timer _watchdogTimer;
        private readonly NativeMethods.LowLevelKeyboardProc _hookProc;

        private const string AutoStartRegPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string AutoStartValueName = "RemoteVibeCodingFocusNav";

        private IntPtr _keyboardHook = IntPtr.Zero;
        private IntPtr _activeTargetHwnd = IntPtr.Zero;
        private SidebarScanner.ScanResult _scan;
        private int _rowIndex;
        private int _colIndex;
        private bool _navActive;
        private bool _autoExpandedSidebar;
        private Point _savedCursorPos;
        private bool _hasSavedCursorPos;

        public FocusNavController()
        {
            ShowInTaskbar = false;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            Size = new Size(1, 1);
            Location = new Point(-32000, -32000);
            Opacity = 0;

            _boxForm = new HighlightBoxForm();
            _hookProc = HookCallback;

            // 仅在选框激活时检测前台窗口是否已切离 Antigravity
            _watchdogTimer = new System.Windows.Forms.Timer { Interval = 250 };
            _watchdogTimer.Tick += WatchdogTimer_Tick;

            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Items.Add("呼出/关闭左侧选框 (Alt+Q / Ctrl+Alt+G)", null, (s, e) => ToggleNavigation());
            menu.Items.Add(new ToolStripSeparator());

            _feishuToggleMenuItem = new ToolStripMenuItem("飞书自动同步通知：检测中", null, (s, e) => ToggleFeishuNotifyEnabled());
            menu.Items.Add(_feishuToggleMenuItem);
            _bridgeToggleMenuItem = new ToolStripMenuItem("飞书双向对话桥接：检测中", null, (s, e) => ToggleBridgeService());
            menu.Items.Add(_bridgeToggleMenuItem);
            menu.Items.Add("发送飞书项目群测试", null, (s, e) => RunFeishuNotifyCommand("--test", "飞书项目群测试"));
            menu.Items.Add(new ToolStripSeparator());

            _autoStartMenuItem = new ToolStripMenuItem("开机自动启动", null, (s, e) => ToggleAutoStart());
            menu.Items.Add(_autoStartMenuItem);
            menu.Items.Add("打开项目目录", null, (s, e) => OpenProjectFolder());
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出", null, (s, e) => Close());

            menu.Opening += (s, e) => RefreshTrayMenuStates();

            _trayIcon = new NotifyIcon
            {
                Icon = SystemIcons.Application,
                Text = "RemoteVibeCoding 桌面伴侣 (Alt+Q 框选 / 飞书双向对话)",
                ContextMenuStrip = menu,
                Visible = true
            };
            EnsureBridgeStartedOnLaunch();
            RefreshTrayMenuStates();
        }

        // 获取飞书通知配置文件路径
        private static string GetFeishuConfigPath()
        {
            return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "notify", "feishu-config.json");
        }

        // 获取飞书双向长连接桥接脚本与 PID 文件路径
        private static string GetBridgeScriptPath()
        {
            return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "notify", "feishu-bridge.js");
        }

        private static string GetBridgePidPath()
        {
            return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "notify", ".feishu-bridge.pid");
        }

        // 获取 RemoteVibeHub 代理脚本与 PID 文件路径
        private static string GetHubAgentScriptPath()
        {
            return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "notify", "hub-agent.js");
        }

        private static string GetHubAgentPidPath()
        {
            return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "notify", ".hub-agent.pid");
        }

        // 检查 RemoteVibeHub 代理进程当前是否存活
        private static int GetRunningHubAgentPid()
        {
            try
            {
                string pidPath = GetHubAgentPidPath();
                if (!File.Exists(pidPath)) return 0;
                int pid;
                if (!int.TryParse(File.ReadAllText(pidPath, Encoding.UTF8).Trim(), out pid) || pid <= 0) return 0;
                using (Process p = Process.GetProcessById(pid))
                {
                    if (!p.HasExited && string.Equals(p.ProcessName, "node", StringComparison.OrdinalIgnoreCase))
                    {
                        return pid;
                    }
                }
            }
            catch
            {
                // 进程已退出时返回 0
            }
            return 0;
        }

        // 只读检查配置中是否启用了 RemoteVibeHub 代理（不解析密钥）
        private static bool IsHubAgentConfiguredEnabled()
        {
            try
            {
                string path = GetFeishuConfigPath();
                if (!File.Exists(path)) return false;
                string text = File.ReadAllText(path, Encoding.UTF8);
                return Regex.IsMatch(text, "\"hub\"\\s*:\\s*\\{[\\s\\S]*?\"enabled\"\\s*:\\s*true", RegexOptions.IgnoreCase);
            }
            catch
            {
                return false;
            }
        }

        // 只读检查是否保留旧版飞书多群长连接（默认 true 兼容过渡期）
        private static bool IsLegacyFeishuGroupEnabled()
        {
            try
            {
                string path = GetFeishuConfigPath();
                if (!File.Exists(path)) return true;
                string text = File.ReadAllText(path, Encoding.UTF8);
                return !Regex.IsMatch(text, "\"legacyFeishuGroupSync\"\\s*:\\s*false", RegexOptions.IgnoreCase);
            }
            catch
            {
                return true;
            }
        }

        // 检查飞书双向桥接守护进程当前是否存活
        private static int GetRunningBridgePid()
        {
            try
            {
                string pidPath = GetBridgePidPath();
                if (!File.Exists(pidPath)) return 0;
                int pid;
                if (!int.TryParse(File.ReadAllText(pidPath, Encoding.UTF8).Trim(), out pid) || pid <= 0) return 0;
                using (Process p = Process.GetProcessById(pid))
                {
                    if (!p.HasExited && string.Equals(p.ProcessName, "node", StringComparison.OrdinalIgnoreCase))
                    {
                        return pid;
                    }
                }
            }
            catch
            {
                // 进程已退出时返回 0
            }
            return 0;
        }

        // 托盘启动时，按配置分别在后台无黑框拉起旧版飞书长连接桥接与新版 RemoteVibeHub 代理
        private void EnsureBridgeStartedOnLaunch()
        {
            if (ReadFeishuEnabledFlag() && IsLegacyFeishuGroupEnabled() && GetRunningBridgePid() == 0 && File.Exists(GetBridgeScriptPath()))
            {
                StartBridgeProcess();
            }
            if (IsHubAgentConfiguredEnabled() && GetRunningHubAgentPid() == 0 && File.Exists(GetHubAgentScriptPath()))
            {
                StartHubAgentProcess();
            }
        }

        // 无黑框启动 RemoteVibeHub 代理进程
        private static bool StartHubAgentProcess()
        {
            try
            {
                string scriptPath = GetHubAgentScriptPath();
                if (!File.Exists(scriptPath)) return false;
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = "node",
                    Arguments = "\"" + scriptPath + "\"",
                    WorkingDirectory = Path.GetDirectoryName(scriptPath),
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                Process.Start(psi);
                AppLog.Write("HUB_AGENT_STARTED_BY_TRAY");
                return true;
            }
            catch (Exception ex)
            {
                AppLog.Write("HUB_AGENT_START_ERR " + ex.Message);
                return false;
            }
        }

        // 停止正在运行的 RemoteVibeHub 代理进程
        private static void StopHubAgentProcess()
        {
            try
            {
                int pid = GetRunningHubAgentPid();
                if (pid > 0)
                {
                    using (Process p = Process.GetProcessById(pid))
                    {
                        p.Kill();
                    }
                    AppLog.Write("HUB_AGENT_STOPPED pid=" + pid);
                }
                string pidPath = GetHubAgentPidPath();
                if (File.Exists(pidPath)) File.Delete(pidPath);
            }
            catch (Exception ex)
            {
                AppLog.Write("HUB_AGENT_STOP_ERR " + ex.Message);
            }
        }

        // 无黑框启动飞书双向对话桥接进程
        private static bool StartBridgeProcess()
        {
            try
            {
                string scriptPath = GetBridgeScriptPath();
                if (!File.Exists(scriptPath)) return false;
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = "node",
                    Arguments = "\"" + scriptPath + "\"",
                    WorkingDirectory = Path.GetDirectoryName(scriptPath),
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                Process.Start(psi);
                AppLog.Write("BRIDGE_STARTED_BY_TRAY");
                return true;
            }
            catch (Exception ex)
            {
                AppLog.Write("BRIDGE_START_ERR " + ex.Message);
                return false;
            }
        }

        // 停止正在运行的飞书双向桥接进程
        private static void StopBridgeProcess()
        {
            try
            {
                int pid = GetRunningBridgePid();
                if (pid > 0)
                {
                    using (Process p = Process.GetProcessById(pid))
                    {
                        p.Kill();
                    }
                    AppLog.Write("BRIDGE_STOPPED pid=" + pid);
                }
                string pidPath = GetBridgePidPath();
                if (File.Exists(pidPath)) File.Delete(pidPath);
            }
            catch (Exception ex)
            {
                AppLog.Write("BRIDGE_STOP_ERR " + ex.Message);
            }
        }

        // 一键启停飞书长连接双向对话桥接服务
        private void ToggleBridgeService()
        {
            int pid = GetRunningBridgePid();
            if (pid > 0)
            {
                StopBridgeProcess();
                RefreshTrayMenuStates();
                _trayIcon.ShowBalloonTip(2200, "飞书双向桥接", "已停止飞书长连接对话服务。", ToolTipIcon.Info);
            }
            else
            {
                bool ok = StartBridgeProcess();
                Thread.Sleep(500);
                RefreshTrayMenuStates();
                _trayIcon.ShowBalloonTip(2500, "飞书双向桥接", ok ? "已启动飞书长连接，可在手机飞书项目群直接沟通。" : "启动失败，请检查 feishu-bridge.log。", ok ? ToolTipIcon.Info : ToolTipIcon.Warning);
            }
        }

        // 刷新托盘菜单中飞书通知开关、双向桥接状态与开机自启的实时勾选状态
        private void RefreshTrayMenuStates()
        {
            bool feishuOn = ReadFeishuEnabledFlag();
            _feishuToggleMenuItem.Checked = feishuOn;
            _feishuToggleMenuItem.Text = feishuOn ? "飞书自动同步通知：已开启（点击暂停）" : "飞书自动同步通知：已暂停（点击开启）";

            int bridgePid = GetRunningBridgePid();
            bool bridgeRunning = bridgePid > 0;
            _bridgeToggleMenuItem.Checked = bridgeRunning;
            _bridgeToggleMenuItem.Text = bridgeRunning ? "飞书双向对话桥接：运行中（点击停止）" : "飞书双向对话桥接：已停止（点击启动）";

            bool autoStart = IsAutoStartEnabled();
            _autoStartMenuItem.Checked = autoStart;
        }

        // 只读检查 feishu-config.json 中的 enabled 状态，不解析也不记录任何密钥
        private static bool ReadFeishuEnabledFlag()
        {
            try
            {
                string path = GetFeishuConfigPath();
                if (!File.Exists(path)) return false;
                string text = File.ReadAllText(path, Encoding.UTF8);
                Match m = Regex.Match(text, "\"enabled\"\\s*:\\s*(true|false)", RegexOptions.IgnoreCase);
                return m.Success && string.Equals(m.Groups[1].Value, "true", StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        }

        // 原地切换 feishu-config.json 中的 enabled 布尔开关，保留其余全部配置字段不动
        private void ToggleFeishuNotifyEnabled()
        {
            try
            {
                string path = GetFeishuConfigPath();
                if (!File.Exists(path))
                {
                    _trayIcon.ShowBalloonTip(2500, "飞书通知", "未找到 notify\\feishu-config.json 配置文件。", ToolTipIcon.Warning);
                    return;
                }
                string text = File.ReadAllText(path, Encoding.UTF8);
                bool cur = ReadFeishuEnabledFlag();
                string nextVal = cur ? "false" : "true";
                string updated = Regex.Replace(
                    text,
                    "(\"enabled\"\\s*:\\s*)(true|false)",
                    "${1}" + nextVal,
                    RegexOptions.IgnoreCase);
                File.WriteAllText(path, updated, Encoding.UTF8);
                RefreshTrayMenuStates();
                _trayIcon.ShowBalloonTip(2200, "飞书项目通知", cur ? "已暂停手机飞书推送。" : "已开启手机飞书按项目推送。", ToolTipIcon.Info);
                AppLog.Write("FEISHU_TOGGLE enabled=" + nextVal);
            }
            catch (Exception ex)
            {
                AppLog.Write("FEISHU_TOGGLE_ERR " + ex.Message);
            }
        }

        // 异步调用 feishu-notify.js 执行战报发送或联调测试
        private void RunFeishuNotifyCommand(string cliFlag, string label)
        {
            string scriptPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "notify", "feishu-notify.js");
            if (!File.Exists(scriptPath))
            {
                _trayIcon.ShowBalloonTip(2500, label, "未找到 notify\\feishu-notify.js 脚本。", ToolTipIcon.Warning);
                return;
            }
            ThreadPool.QueueUserWorkItem(_ =>
            {
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo
                    {
                        FileName = "node",
                        Arguments = string.Format("\"{0}\" {1}", scriptPath, cliFlag),
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true,
                        StandardOutputEncoding = Encoding.UTF8,
                        StandardErrorEncoding = Encoding.UTF8
                    };
                    using (Process p = Process.Start(psi))
                    {
                        string stdout = p.StandardOutput.ReadToEnd().Trim();
                        string stderr = p.StandardError.ReadToEnd().Trim();
                        p.WaitForExit(15000);
                        bool ok = p.ExitCode == 0;
                        string tip = ok
                            ? (string.IsNullOrEmpty(stdout) ? "已发送成功，请查看手机飞书。" : stdout)
                            : (string.IsNullOrEmpty(stderr) ? "发送失败，请查看 feishu-notify.log。" : stderr);
                        if (tip.Length > 120) tip = tip.Substring(0, 120) + "...";
                        BeginInvoke(new Action(() =>
                            _trayIcon.ShowBalloonTip(3000, label, tip, ok ? ToolTipIcon.Info : ToolTipIcon.Warning)));
                    }
                }
                catch (Exception ex)
                {
                    BeginInvoke(new Action(() =>
                        _trayIcon.ShowBalloonTip(3000, label, "执行失败: " + ex.Message, ToolTipIcon.Warning)));
                }
            });
        }

        // 检查当前用户的开机自启注册表项是否存在
        private static bool IsAutoStartEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(AutoStartRegPath, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(AutoStartValueName);
                    return val != null && !string.IsNullOrWhiteSpace(val.ToString());
                }
            }
            catch
            {
                return false;
            }
        }

        // 切换当前用户级开机自动启动（无需管理员权限）
        private void ToggleAutoStart()
        {
            try
            {
                bool enabled = IsAutoStartEnabled();
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(AutoStartRegPath, true))
                {
                    if (key == null) return;
                    if (enabled)
                    {
                        key.DeleteValue(AutoStartValueName, false);
                    }
                    else
                    {
                        key.SetValue(AutoStartValueName, "\"" + Application.ExecutablePath + "\"");
                    }
                }
                RefreshTrayMenuStates();
                _trayIcon.ShowBalloonTip(2200, "开机自动启动", enabled ? "已关闭开机自动启动。" : "已开启开机自动启动。", ToolTipIcon.Info);
            }
            catch (Exception ex)
            {
                AppLog.Write("AUTOSTART_ERR " + ex.Message);
            }
        }

        // 打开本项目根目录方便查看配置与日志
        private static void OpenProjectFolder()
        {
            try
            {
                Process.Start("explorer.exe", AppDomain.CurrentDomain.BaseDirectory);
            }
            catch
            {
                // 忽略打开目录异常
            }
        }

        // 启动时创建消息窗口句柄但不显示主窗体，避免出现在任务切换列表中
        protected override void SetVisibleCore(bool value)
        {
            if (!IsHandleCreated)
            {
                CreateHandle();
                value = false;
            }
            base.SetVisibleCore(value);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            AppLog.Reset();

            bool okAltQ = NativeMethods.RegisterHotKey(
                Handle,
                HOTKEY_ID_ALT_Q,
                NativeMethods.MOD_ALT | NativeMethods.MOD_NOREPEAT,
                VK_Q);
            int errAltQ = okAltQ ? 0 : Marshal.GetLastWin32Error();

            bool okCtrlAltG = NativeMethods.RegisterHotKey(
                Handle,
                HOTKEY_ID_CTRL_ALT_G,
                NativeMethods.MOD_CONTROL | NativeMethods.MOD_ALT | NativeMethods.MOD_NOREPEAT,
                VK_G);
            int errCtrlAltG = okCtrlAltG ? 0 : Marshal.GetLastWin32Error();

            AppLog.Write(string.Format("HOTKEY_REGISTER Alt+Q={0}(err={1}) Ctrl+Alt+G={2}(err={3})",
                okAltQ, errAltQ, okCtrlAltG, errCtrlAltG));

            if (!okAltQ && !okCtrlAltG)
            {
                _trayIcon.ShowBalloonTip(4000, "Antigravity 框选原型", "热键 Alt+Q 与 Ctrl+Alt+G 均注册失败，请检查热键冲突。", ToolTipIcon.Warning);
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            DeactivateNavigation(false);
            StopBridgeProcess();
            StopHubAgentProcess();
            NativeMethods.UnregisterHotKey(Handle, HOTKEY_ID_ALT_Q);
            NativeMethods.UnregisterHotKey(Handle, HOTKEY_ID_CTRL_ALT_G);
            _trayIcon.Visible = false;
            _trayIcon.Dispose();
            _boxForm.Dispose();
            base.OnFormClosing(e);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == NativeMethods.WM_HOTKEY)
            {
                int id = m.WParam.ToInt32();
                if (id == HOTKEY_ID_ALT_Q || id == HOTKEY_ID_CTRL_ALT_G)
                {
                    AppLog.Write("HOTKEY_TRIGGERED id=" + id);
                    ToggleNavigation();
                    return;
                }
            }
            base.WndProc(ref m);
        }

        // 切换左侧栏选框的激活与关闭状态
        private void ToggleNavigation()
        {
            if (_navActive)
            {
                AppLog.Write("NAV_DEACTIVATE by toggle");
                DeactivateNavigation(true, true);
                return;
            }

            IntPtr fg = NativeMethods.GetForegroundWindow();
            string procName = NativeMethods.GetProcessNameByWindow(fg);
            if (!NativeMethods.IsAllowedTargetProcess(procName))
            {
                // 前台不是 Antigravity 时直接忽略，严格遵守安全边界
                AppLog.Write("IGNORED_NON_AGY_FOREGROUND proc=" + procName);
                return;
            }

            SidebarScanner.ScanResult scan = SidebarScanner.Scan(fg);
            bool autoExpanded = false;
            if (scan == null || !scan.SidebarFound || scan.Rows.Count == 0)
            {
                // 若左侧边栏当前处于折叠状态，自动发送官方快捷键 Ctrl+B 展开后再扫描
                AppLog.Write("SIDEBAR_COLLAPSED_AUTO_EXPAND");
                NativeMethods.SendCtrlB();
                Thread.Sleep(280);
                scan = SidebarScanner.Scan(fg);
                autoExpanded = true;
            }

            if (scan == null || !scan.SidebarFound || scan.Rows.Count == 0)
            {
                AppLog.Write("SCAN_EMPTY hwnd=" + fg);
                return;
            }

            AppLog.Write("SCAN_OK rows=" + scan.Rows.Count + " sidebar=" + scan.SidebarBounds + " autoExpanded=" + autoExpanded);
            _savedCursorPos = Cursor.Position;
            _hasSavedCursorPos = true;
            _autoExpandedSidebar = autoExpanded;
            _activeTargetHwnd = fg;
            _scan = scan;
            _rowIndex = PickInitialRowIndex(scan.Rows);
            _colIndex = 0;
            _navActive = true;

            InstallKeyboardHook();
            _watchdogTimer.Start();
            RenderCurrentSelection();
        }

        // 首次打开选框时，优先定位到左侧栏中第一个项目行，方便立即上下挑项目
        private static int PickInitialRowIndex(List<NavRow> rows)
        {
            for (int i = 0; i < rows.Count; i++)
            {
                string name = rows[i].Items[0].Name;
                if (name.Contains("这台电脑") || name.Contains("This computer"))
                {
                    return i;
                }
            }
            for (int i = 0; i < rows.Count; i++)
            {
                if (rows[i].Items[0].Name == "项目" || rows[i].Items[0].Name == "Projects")
                {
                    return Math.Min(i + 1, rows.Count - 1);
                }
            }
            return 0;
        }

        // 关闭选框、卸载键盘钩子并按需将鼠标恢复到呼出选框前的原始位置，取消时同步还原自动展开的边栏
        private void DeactivateNavigation(bool restoreCursor, bool restoreSidebarIfAutoExpanded = false)
        {
            _navActive = false;
            _watchdogTimer.Stop();
            UninstallKeyboardHook();
            _boxForm.HideOverlay();
            if (restoreCursor && _hasSavedCursorPos)
            {
                NativeMethods.SetCursorPos(_savedCursorPos.X, _savedCursorPos.Y);
            }
            if (restoreSidebarIfAutoExpanded && _autoExpandedSidebar)
            {
                NativeMethods.SendCtrlB();
                _autoExpandedSidebar = false;
            }
            if (restoreCursor)
            {
                _hasSavedCursorPos = false;
                _autoExpandedSidebar = false;
            }
        }

        // 监测前台窗口，用户切出 Antigravity 后自动收起选框
        private void WatchdogTimer_Tick(object sender, EventArgs e)
        {
            if (!_navActive) return;
            IntPtr fg = NativeMethods.GetForegroundWindow();
            if (fg != _activeTargetHwnd)
            {
                string procName = NativeMethods.GetProcessNameByWindow(fg);
                if (!NativeMethods.IsAllowedTargetProcess(procName))
                {
                    DeactivateNavigation(false);
                }
            }
        }

        // 仅在选框打开期间挂载低级键盘钩子
        private void InstallKeyboardHook()
        {
            if (_keyboardHook != IntPtr.Zero) return;
            using (Process cur = Process.GetCurrentProcess())
            using (ProcessModule mod = cur.MainModule)
            {
                _keyboardHook = NativeMethods.SetWindowsHookEx(
                    NativeMethods.WH_KEYBOARD_LL,
                    _hookProc,
                    NativeMethods.GetModuleHandle(mod.ModuleName),
                    0);
            }
        }

        // 卸载低级键盘钩子，恢复正常键鼠输入
        private void UninstallKeyboardHook()
        {
            if (_keyboardHook != IntPtr.Zero)
            {
                NativeMethods.UnhookWindowsHookEx(_keyboardHook);
                _keyboardHook = IntPtr.Zero;
            }
        }

        // 拦截导航按键并将操作投递回主线程，保证回调极速返回不卡顿系统
        private IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && _navActive)
            {
                int msg = wParam.ToInt32();
                bool isKeyDown = (msg == NativeMethods.WM_KEYDOWN || msg == NativeMethods.WM_SYSKEYDOWN);
                bool isKeyUp = (msg == NativeMethods.WM_KEYUP || msg == NativeMethods.WM_SYSKEYUP);

                if (isKeyDown || isKeyUp)
                {
                    NativeMethods.KBDLLHOOKSTRUCT info = (NativeMethods.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(NativeMethods.KBDLLHOOKSTRUCT));
                    Keys key = (Keys)info.vkCode;

                    if (key == Keys.Up || key == Keys.Down || key == Keys.Left || key == Keys.Right ||
                        key == Keys.PageUp || key == Keys.PageDown ||
                        key == Keys.Enter || key == Keys.Escape)
                    {
                        if (isKeyDown)
                        {
                            BeginInvoke(new Action<Keys>(HandleNavKey), key);
                        }
                        // 吞掉导航键的按下与抬起事件，防止误输入到 Antigravity 聊天框
                        return (IntPtr)1;
                    }
                }
            }

            return NativeMethods.CallNextHookEx(_keyboardHook, nCode, wParam, lParam);
        }

        // 在主线程处理上下左右、回车确认及退出按键
        private void HandleNavKey(Keys key)
        {
            if (!_navActive || _scan == null || _scan.Rows.Count == 0) return;

            switch (key)
            {
                case Keys.Escape:
                    DeactivateNavigation(true, true);
                    break;

                case Keys.Up:
                    MoveVertical(-1);
                    break;

                case Keys.Down:
                    MoveVertical(1);
                    break;

                case Keys.PageUp:
                    JumpToAdjacentProject(-1);
                    break;

                case Keys.PageDown:
                    JumpToAdjacentProject(1);
                    break;

                case Keys.Left:
                    MoveHorizontal(-1);
                    break;

                case Keys.Right:
                    MoveHorizontal(1);
                    break;

                case Keys.Enter:
                    ConfirmSelection();
                    break;
            }
        }

        // 按 PageUp / PageDown 快速跨过中间历史对话，直接跳到上一个或下一个项目标题行
        private void JumpToAdjacentProject(int direction)
        {
            List<int> projectRows = new List<int>();
            for (int i = 0; i < _scan.Rows.Count; i++)
            {
                if (_scan.Rows[i].Items[0].IsProjectRow)
                {
                    projectRows.Add(i);
                }
            }
            if (projectRows.Count == 0)
            {
                MoveVertical(direction);
                return;
            }

            if (direction > 0)
            {
                foreach (int idx in projectRows)
                {
                    if (idx > _rowIndex)
                    {
                        _rowIndex = idx;
                        _colIndex = 0;
                        RenderCurrentSelection();
                        return;
                    }
                }
                _rowIndex = projectRows[0];
            }
            else
            {
                for (int i = projectRows.Count - 1; i >= 0; i--)
                {
                    if (projectRows[i] < _rowIndex)
                    {
                        _rowIndex = projectRows[i];
                        _colIndex = 0;
                        RenderCurrentSelection();
                        return;
                    }
                }
                _rowIndex = projectRows[projectRows.Count - 1];
            }

            _colIndex = 0;
            RenderCurrentSelection();
        }

        // 上下移动选中行，触及边界时自动滚动左侧栏并重新扫描
        private void MoveVertical(int delta)
        {
            int nextRow = _rowIndex + delta;
            if (nextRow >= 0 && nextRow < _scan.Rows.Count)
            {
                _rowIndex = nextRow;
                _colIndex = 0;
                RenderCurrentSelection();
                return;
            }

            // 到达当前可见列表顶部或底部时，尝试在边栏中部滚动列表以加载更多项目
            string prevName = _scan.Rows[_rowIndex].Items[0].Name;
            Point scrollPt = new Point(
                _scan.SidebarBounds.Left + _scan.SidebarBounds.Width / 2,
                _scan.SidebarBounds.Top + _scan.SidebarBounds.Height / 2);

            NativeMethods.ScrollAt(scrollPt, delta > 0 ? -360 : 360);
            Thread.Sleep(140);

            SidebarScanner.ScanResult rescanned = SidebarScanner.Scan(_activeTargetHwnd);
            if (rescanned != null && rescanned.Rows.Count > 0)
            {
                _scan = rescanned;
                int foundIdx = _scan.Rows.FindIndex(r => r.Items[0].Name == prevName);
                if (foundIdx >= 0)
                {
                    _rowIndex = Math.Max(0, Math.Min(_scan.Rows.Count - 1, foundIdx + delta));
                }
                else
                {
                    _rowIndex = delta > 0 ? _scan.Rows.Count - 1 : 0;
                }
                _colIndex = 0;
                RenderCurrentSelection();
            }
        }

        // 在同一行内左右切换主项与右侧辅助按钮（如“归档”或“在项目中新建对话”）
        private void MoveHorizontal(int delta)
        {
            NavRow row = _scan.Rows[_rowIndex];
            if (row.Items.Count <= 1) return;

            int nextCol = _colIndex + delta;
            if (nextCol < 0) nextCol = row.Items.Count - 1;
            if (nextCol >= row.Items.Count) nextCol = 0;

            _colIndex = nextCol;
            RenderCurrentSelection();
        }

        // 判断所选项是否会进入对话编辑界面，用于决定跳转后是否自动将键盘焦点切离左侧边栏
        private static bool ShouldFocusChatInputAfterClick(NavItem item, int colIndex)
        {
            if (item == null) return false;
            if (item.Name == "新建对话" || item.Name == "在项目中新建对话") return true;
            if (colIndex != 0) return false;
            if (item.Name == "插件" || item.Name == "自动化" || item.Name == "设置") return false;
            return string.Equals(item.ControlTypeName, "Hyperlink", StringComparison.OrdinalIgnoreCase);
        }

        // 点击当前选中的目标节点，若是项目展开按钮则保留选框，否则点击后将鼠标还原原位并释放左侧焦点
        private void ConfirmSelection()
        {
            NavRow row = _scan.Rows[_rowIndex];
            int col = Math.Min(_colIndex, row.Items.Count - 1);
            NavItem item = row.Items[col];
            bool keepOpen = item.KeepOpenAfterClick && col == 0;
            bool shouldFocusInput = !keepOpen && ShouldFocusChatInputAfterClick(item, col);
            string clickedName = item.Name;
            IntPtr targetHwnd = _activeTargetHwnd;
            Point restorePos = _savedCursorPos;
            bool shouldRestore = _hasSavedCursorPos;

            // 先隐藏选框并暂时卸载钩子，再执行真实点击
            DeactivateNavigation(false);
            NativeMethods.ClickAt(item.ClickPoint);

            if (keepOpen)
            {
                Thread.Sleep(220);
                SidebarScanner.ScanResult rescanned = SidebarScanner.Scan(targetHwnd);
                if (rescanned != null && rescanned.Rows.Count > 0)
                {
                    _scan = rescanned;
                    int idx = _scan.Rows.FindIndex(r => r.Items[0].Name == clickedName);
                    _rowIndex = idx >= 0 ? idx : 0;
                    _colIndex = 0;
                    _navActive = true;
                    InstallKeyboardHook();
                    _watchdogTimer.Start();
                    RenderCurrentSelection();
                }
            }
            else
            {
                // 先等待点击事件生效并立刻将鼠标光标还原到呼出选框前的原始位置
                Thread.Sleep(40);
                if (shouldRestore)
                {
                    NativeMethods.SetCursorPos(restorePos.X, restorePos.Y);
                }
                _hasSavedCursorPos = false;

                // 若点进了对话或新建对话，在不移动鼠标的前提下发送官方快捷键 Ctrl+L 将键盘焦点切回输入框
                if (shouldFocusInput)
                {
                    Thread.Sleep(160);
                    IntPtr fg = NativeMethods.GetForegroundWindow();
                    if (NativeMethods.IsAllowedTargetProcess(NativeMethods.GetProcessNameByWindow(fg)))
                    {
                        NativeMethods.SendCtrlL();
                        AppLog.Write("FOCUS_RELEASED_VIA_CTRL_L");
                    }
                }
            }
        }

        // 同步原生悬停效果并刷新柔和圆角细框
        private void RenderCurrentSelection()
        {
            if (!_navActive || _scan == null || _scan.Rows.Count == 0) return;

            NavRow row = _scan.Rows[_rowIndex];
            if (_colIndex >= row.Items.Count) _colIndex = 0;
            NavItem item = row.Items[_colIndex];

            // 同步将鼠标悬停到目标元素，触发 Antigravity 原生浅灰高亮与右侧归档/新建图标显示
            NativeMethods.HoverAt(item.ClickPoint);
            _boxForm.ShowAround(item.Bounds);
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            NativeMethods.EnablePerMonitorDpi();

            // 支持命令行只读自检模式，用于自动验证安全边界和左侧栏解析结果
            if (args.Length > 0 && string.Equals(args[0], "--self-test", StringComparison.OrdinalIgnoreCase))
            {
                return RunSelfTest();
            }

            // 支持将飞书消息（文本 + 可选目标对话标题/新建对话标志 + 可选多张暂存图片）直发到桌面 Antigravity App
            if (args.Length >= 2 && string.Equals(args[0], "--send-desktop-file", StringComparison.OrdinalIgnoreCase))
            {
                string textFile = args[1];
                string targetTitle = string.Empty;
                bool createNewChat = false;
                List<string> imageFiles = new List<string>();
                for (int i = 2; i < args.Length; i++)
                {
                    if (string.Equals(args[i], "--target-title", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                    {
                        targetTitle = args[++i] ?? string.Empty;
                    }
                    else if (string.Equals(args[i], "--new-chat", StringComparison.OrdinalIgnoreCase))
                    {
                        createNewChat = true;
                    }
                    else if (!string.IsNullOrWhiteSpace(args[i]))
                    {
                        imageFiles.Add(args[i]);
                    }
                }
                return RunSendDesktopFile(textFile, imageFiles, targetTitle, createNewChat);
            }

            // 支持向桌面 Antigravity App 发送官方取消快捷键 Ctrl+D
            if (args.Length > 0 && string.Equals(args[0], "--cancel-desktop", StringComparison.OrdinalIgnoreCase))
            {
                return RunCancelDesktop();
            }

            // 支持只读查询当前桌面 Antigravity 对话的总轮次数与窗口标题（用于即时撤销同步）
            if (args.Length > 0 && string.Equals(args[0], "--get-turn-count", StringComparison.OrdinalIgnoreCase))
            {
                return RunGetTurnCount();
            }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, "Local\\AntigravityFocusNav_Prototype_v1", out createdNew))
            {
                if (!createdNew)
                {
                    return 0;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new FocusNavController());
            }

            return 0;
        }

        // 执行只读自动化自检，不弹窗口、不触发任何模拟点击
        private static int RunSelfTest()
        {
            NativeMethods.AttachConsole(-1);
            try { Console.OutputEncoding = Encoding.UTF8; } catch { }

            bool allowAgy = NativeMethods.IsAllowedTargetProcess("Antigravity");
            bool denyWeixin = !NativeMethods.IsAllowedTargetProcess("Weixin");
            bool denyWeChat = !NativeMethods.IsAllowedTargetProcess("WeChat");
            bool denyExplorer = !NativeMethods.IsAllowedTargetProcess("explorer");

            Console.WriteLine("SECURITY_CHECK: Antigravity={0}, BlockWeixin={1}, BlockWeChat={2}, BlockExplorer={3}",
                allowAgy, denyWeixin, denyWeChat, denyExplorer);

            if (!allowAgy || !denyWeixin || !denyWeChat || !denyExplorer)
            {
                Console.WriteLine("SELF_TEST_FAILED: Security allowlist check failed.");
                return 2;
            }

            Process proc = Process.GetProcessesByName("Antigravity").FirstOrDefault(p => p.MainWindowHandle != IntPtr.Zero);
            if (proc == null)
            {
                Console.WriteLine("SELF_TEST_SKIPPED: Antigravity window not found.");
                return 0;
            }

            SidebarScanner.ScanResult scan = SidebarScanner.Scan(proc.MainWindowHandle);
            if (scan == null)
            {
                Console.WriteLine("SELF_TEST_FAILED: Scan returned null.");
                return 3;
            }

            if (!scan.SidebarFound)
            {
                Console.WriteLine("SIDEBAR_STATE=COLLAPSED (Runtime will auto-expand via Ctrl+B on Alt+Q)");
                Console.WriteLine("SELF_TEST_PASSED");
                return 0;
            }

            if (scan.Rows.Count == 0)
            {
                Console.WriteLine("SELF_TEST_FAILED: Sidebar found but no visible items parsed.");
                return 3;
            }

            int projectCount = scan.Rows.Count(r => r.Items[0].IsProjectRow);
            Console.WriteLine("SIDEBAR_RECT={0},{1},{2}x{3} | VISIBLE_ROWS={4} | PROJECT_ROWS={5}",
                scan.SidebarBounds.Left, scan.SidebarBounds.Top, scan.SidebarBounds.Width, scan.SidebarBounds.Height, scan.Rows.Count, projectCount);

            for (int i = 0; i < Math.Min(scan.Rows.Count, 10); i++)
            {
                NavRow r = scan.Rows[i];
                NavItem main = r.Items[0];
                Console.WriteLine("ROW[{0}] cols={1} | {2} | box=({3},{4},{5}x{6}) | click=({7},{8}) | keepOpen={9}",
                    i + 1, r.Items.Count, main.Name, main.Bounds.Left, main.Bounds.Top, main.Bounds.Width, main.Bounds.Height,
                    main.ClickPoint.X, main.ClickPoint.Y, main.KeepOpenAfterClick);
            }

            bool titleMatchOk =
                DoesTitleMatch("Converting China Mobile R...", "Converting China Mobile Remote Control") &&
                !DoesTitleMatch("Surface Pro 5 轻量化系统推荐分析", "Converting China Mobile Remote Control");
            Console.WriteLine("TITLE_MATCH_CHECK={0}", titleMatchOk);
            if (!titleMatchOk)
            {
                Console.WriteLine("SELF_TEST_FAILED: Title matching check failed.");
                return 2;
            }

            Console.WriteLine("SELF_TEST_PASSED");
            return 0;
        }

        // 规范化对话标题以便兼容窗口标题尾部省略号与空白差异
        private static string NormalizeTitleForMatch(string rawTitle)
        {
            if (string.IsNullOrWhiteSpace(rawTitle)) return string.Empty;
            string s = rawTitle.Trim();
            s = Regex.Replace(s, @"\s*[-–—]\s*Antigravity\s*$", string.Empty, RegexOptions.IgnoreCase);
            s = Regex.Replace(s, @"(\.\.\.|…)+$", string.Empty);
            s = Regex.Replace(s, @"\s+", " ").Trim().ToLowerInvariant();
            return s;
        }

        // 判断两个对话标题是否指向同一会话（兼容长标题被截断为前缀的情况）
        private static bool DoesTitleMatch(string actualTitle, string expectedTitle)
        {
            string a = NormalizeTitleForMatch(actualTitle);
            string b = NormalizeTitleForMatch(expectedTitle);
            if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b)) return false;
            if (string.Equals(a, b, StringComparison.Ordinal)) return true;
            if (a.Length >= 4 && b.Length >= 4)
            {
                if (a.StartsWith(b, StringComparison.Ordinal) || b.StartsWith(a, StringComparison.Ordinal)) return true;
                if (a.Length >= 6 && b.Length >= 6 && (a.Contains(b) || b.Contains(a))) return true;
            }
            return false;
        }

        // 核对并在需要时通过左侧边栏自动切换至目标对话（或点击新建对话），防止消息发错窗口
        private static bool EnsureTargetConversation(IntPtr hwnd, string targetTitle, bool createNewChat, out string errorMessage)
        {
            errorMessage = string.Empty;
            if (!createNewChat && string.IsNullOrWhiteSpace(targetTitle))
            {
                return true;
            }

            string curTitle = NativeMethods.ReadWindowTitle(hwnd);
            if (!createNewChat && DoesTitleMatch(curTitle, targetTitle))
            {
                return true;
            }

            Point savedCursor = Cursor.Position;
            bool autoExpanded = false;
            try
            {
                SidebarScanner.ScanResult scan = SidebarScanner.Scan(hwnd);
                if (scan == null || !scan.SidebarFound)
                {
                    NativeMethods.SendCtrlB();
                    Thread.Sleep(320);
                    autoExpanded = true;
                    scan = SidebarScanner.Scan(hwnd);
                }

                if (scan == null || !scan.SidebarFound || scan.Rows.Count == 0)
                {
                    errorMessage = "未能读取电脑端 Antigravity 左侧对话列表，无法自动切换目标对话，请先在电脑端手动切到对应对话后重试。";
                    return false;
                }

                if (createNewChat)
                {
                    NavItem newChatItem = null;
                    foreach (NavRow row in scan.Rows)
                    {
                        NavItem main = row.Items[0];
                        if (string.Equals(main.Name, "新建对话", StringComparison.OrdinalIgnoreCase) ||
                            string.Equals(main.Name, "New Chat", StringComparison.OrdinalIgnoreCase))
                        {
                            newChatItem = main;
                            break;
                        }
                    }

                    if (newChatItem == null)
                    {
                        errorMessage = "未在左侧边栏找到「新建对话」入口，无法自动开启新对话。";
                        return false;
                    }

                    NativeMethods.ClickAt(newChatItem.ClickPoint);
                    Thread.Sleep(450);
                    return true;
                }

                NavItem matchedItem = null;
                foreach (NavRow row in scan.Rows)
                {
                    NavItem main = row.Items[0];
                    if (main.IsProjectRow || main.KeepOpenAfterClick) continue;
                    if (DoesTitleMatch(main.Name, targetTitle))
                    {
                        matchedItem = main;
                        break;
                    }
                }

                if (matchedItem == null)
                {
                    string displayCur = string.IsNullOrWhiteSpace(curTitle) ? "未知对话" : curTitle;
                    errorMessage = "未在电脑端 Antigravity 左侧可见列表中找到目标对话「" + targetTitle + "」（当前打开窗口为「" + displayCur + "」）。为防止发错窗口已取消发送，请在电脑端切回该对话或展开对应项目后重试。";
                    return false;
                }

                NativeMethods.ClickAt(matchedItem.ClickPoint);
                Thread.Sleep(500);
                return true;
            }
            finally
            {
                if (autoExpanded)
                {
                    NativeMethods.SendCtrlB();
                    Thread.Sleep(180);
                }
                NativeMethods.SetCursorPos(savedCursor.X, savedCursor.Y);
            }
        }

        // 查找桌面 Antigravity 主窗口并将其置前，严格校验进程白名单与锁屏状态
        private static IntPtr FocusAntigravityMainWindow(out string errorMessage)
        {
            errorMessage = string.Empty;
            if (NativeMethods.IsWorkstationLocked())
            {
                errorMessage = "电脑当前处于锁屏状态，无法向桌面 Antigravity 窗口发送消息，请先解锁电脑。";
                return IntPtr.Zero;
            }

            Process proc = Process.GetProcessesByName("Antigravity").FirstOrDefault(p => p.MainWindowHandle != IntPtr.Zero);
            if (proc == null || !NativeMethods.IsAllowedTargetProcess(proc.ProcessName))
            {
                errorMessage = "未检测到正在运行的桌面端 Antigravity 窗口，请先打开 Antigravity。";
                return IntPtr.Zero;
            }

            IntPtr hwnd = proc.MainWindowHandle;
            if (NativeMethods.IsIconic(hwnd))
            {
                NativeMethods.ShowWindow(hwnd, NativeMethods.SW_RESTORE);
                Thread.Sleep(150);
            }

            NativeMethods.SetForegroundWindow(hwnd);
            Thread.Sleep(120);

            IntPtr fg = NativeMethods.GetForegroundWindow();
            if (!NativeMethods.IsAllowedTargetProcess(NativeMethods.GetProcessNameByWindow(fg)))
            {
                // 若系统焦点抢占保护阻止首次置前，再尝试一次还原置前
                NativeMethods.ShowWindow(hwnd, NativeMethods.SW_RESTORE);
                NativeMethods.SetForegroundWindow(hwnd);
                Thread.Sleep(150);
                fg = NativeMethods.GetForegroundWindow();
                if (!NativeMethods.IsAllowedTargetProcess(NativeMethods.GetProcessNameByWindow(fg)))
                {
                    errorMessage = "无法将 Antigravity 窗口切换到前台，可能被管理员权限窗口遮挡。";
                    return IntPtr.Zero;
                }
            }

            return hwnd;
        }

        // 将单张本地图片写入系统剪贴板并粘贴至当前输入框（优先位图粘贴，不兼容格式如 WebP 自动降级为文件剪贴板粘贴）
        private static void PasteSingleImage(string imagePath)
        {
            if (string.IsNullOrWhiteSpace(imagePath) || !File.Exists(imagePath)) return;

            bool pasted = false;
            try
            {
                using (Image rawImg = Image.FromFile(imagePath))
                using (Bitmap bmp = new Bitmap(rawImg))
                {
                    Clipboard.SetImage(bmp);
                    Thread.Sleep(80);
                    NativeMethods.SendCtrlV();
                    // 在释放位图对象前等待 Antigravity 输入框完成图片读取与缩略图挂载
                    Thread.Sleep(500);
                    pasted = true;
                }
            }
            catch
            {
                // 若遇到 WebP 等 GDI+ 原生不支持的编码格式，降级使用标准文件剪贴板供 Electron 读取
            }

            if (!pasted)
            {
                StringCollection files = new StringCollection();
                files.Add(Path.GetFullPath(imagePath));
                Clipboard.SetFileDropList(files);
                Thread.Sleep(80);
                NativeMethods.SendCtrlV();
                Thread.Sleep(500);
            }
        }

        // 将 UTF-8 文本与可选多张图片依次粘贴并回车发送至桌面 Antigravity 指定对话输入框，同时保护原剪贴板文本
        private static int RunSendDesktopFile(string filePath, List<string> imageFiles, string targetTitle, bool createNewChat)
        {
            NativeMethods.AttachConsole(-1);
            try { Console.OutputEncoding = Encoding.UTF8; } catch { }

            if (!File.Exists(filePath))
            {
                Console.Error.WriteLine("消息临时文件不存在。");
                return 2;
            }

            string text = File.ReadAllText(filePath, Encoding.UTF8).Trim();
            if (string.IsNullOrEmpty(text))
            {
                Console.Error.WriteLine("消息内容为空。");
                return 2;
            }

            string err;
            IntPtr hwnd = FocusAntigravityMainWindow(out err);
            if (hwnd == IntPtr.Zero)
            {
                Console.Error.WriteLine(err);
                return 3;
            }

            string switchErr;
            if (!EnsureTargetConversation(hwnd, targetTitle, createNewChat, out switchErr))
            {
                Console.Error.WriteLine(switchErr);
                return 5;
            }

            string savedClipboard = null;
            bool hadTextClipboard = false;
            try
            {
                if (Clipboard.ContainsText())
                {
                    savedClipboard = Clipboard.GetText();
                    hadTextClipboard = true;
                }
            }
            catch
            {
                // 忽略剪贴板暂忙状态
            }

            try
            {
                // 使用官方快捷键 Ctrl+L 聚焦桌面端消息输入框
                NativeMethods.SendCtrlL();
                Thread.Sleep(120);

                // 先依次粘贴所有暂存图片，确保以附件形式挂入当前消息
                int pastedImages = 0;
                if (imageFiles != null)
                {
                    foreach (string imgPath in imageFiles)
                    {
                        if (File.Exists(imgPath))
                        {
                            PasteSingleImage(imgPath);
                            pastedImages++;
                        }
                    }
                }

                Clipboard.SetText(text, TextDataFormat.UnicodeText);
                Thread.Sleep(50);

                NativeMethods.SendCtrlV();
                Thread.Sleep(pastedImages > 0 ? 180 : 100);

                NativeMethods.SendSingleKey(NativeMethods.VK_RETURN_KEY);
                Thread.Sleep(100);

                Console.WriteLine("DESKTOP_SENT_OK images=" + pastedImages);
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("发送至桌面 Antigravity 失败: " + ex.Message);
                return 4;
            }
            finally
            {
                if (hadTextClipboard && savedClipboard != null)
                {
                    try { Clipboard.SetText(savedClipboard, TextDataFormat.UnicodeText); } catch { }
                }
            }
        }

        // 向桌面 Antigravity 窗口发送官方取消响应快捷键 Ctrl+D
        private static int RunCancelDesktop()
        {
            NativeMethods.AttachConsole(-1);
            try { Console.OutputEncoding = Encoding.UTF8; } catch { }

            string err;
            IntPtr hwnd = FocusAntigravityMainWindow(out err);
            if (hwnd == IntPtr.Zero)
            {
                Console.Error.WriteLine(err);
                return 3;
            }

            NativeMethods.SendCtrlD();
            Console.WriteLine("DESKTOP_CANCELED_OK");
            return 0;
        }

        // 对字符串进行轻量 JSON 转义
        private static string EscapeJsonString(string s)
        {
            if (string.IsNullOrEmpty(s)) return string.Empty;
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n");
        }

        // 只读获取桌面 Antigravity 窗口当前展示的对话总轮次数及窗口标题，不改动任何界面状态
        private static int RunGetTurnCount()
        {
            NativeMethods.AttachConsole(-1);
            try { Console.OutputEncoding = Encoding.UTF8; } catch { }

            Process proc = Process.GetProcessesByName("Antigravity").FirstOrDefault(p => p.MainWindowHandle != IntPtr.Zero);
            if (proc == null || !NativeMethods.IsAllowedTargetProcess(proc.ProcessName) || NativeMethods.IsIconic(proc.MainWindowHandle))
            {
                Console.WriteLine("{\"ok\":false,\"turnCount\":-1,\"windowTitle\":\"\"}");
                return 0;
            }

            string title = proc.MainWindowTitle ?? string.Empty;
            int turnCount = -1;

            try
            {
                AutomationElement root = AutomationElement.FromHandle(proc.MainWindowHandle);
                if (root != null)
                {
                    AutomationElementCollection btns = root.FindAll(
                        TreeScope.Descendants,
                        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));

                    for (int i = 0; i < btns.Count; i++)
                    {
                        try
                        {
                            string name = btns[i].Current.Name;
                            if (string.IsNullOrEmpty(name)) continue;
                            Match m = Regex.Match(name, @"共\s*(\d+)\s*轮|of\s+(\d+)", RegexOptions.IgnoreCase);
                            if (m.Success)
                            {
                                string numText = m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value;
                                int parsed;
                                if (int.TryParse(numText, out parsed))
                                {
                                    turnCount = parsed;
                                    break;
                                }
                            }
                        }
                        catch
                        {
                            // 跳过遍历时的瞬态节点
                        }
                    }
                }
            }
            catch
            {
                // 只读查询异常时返回 -1 避免误判
            }

            Console.WriteLine(string.Format(
                "{{\"ok\":{0},\"turnCount\":{1},\"windowTitle\":\"{2}\"}}",
                turnCount >= 0 ? "true" : "false",
                turnCount,
                EscapeJsonString(title)));
            return 0;
        }
    }
}
