# R1-B Win32 interop (PowerShell 5.1 / .NET Framework compatible).
# Loaded once per driver process. No product code is modified.

if (-not ([System.Management.Automation.PSTypeName]'R1BWin32').Type) {
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public sealed class R1BWindowInfo {
    public IntPtr Hwnd;
    public uint Pid;
    public string Title;
    public string ClassName;
    public bool Visible;
    public bool PidOk;
    public bool RectOk;
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
}

public sealed class R1BWindowEnumResult {
    public bool EnumOk;
    public int ErrorCode;
    public bool Complete;
    public R1BWindowInfo[] Windows;
}

public struct R1BProcessTimesInfo {
    public bool Ok;
    public long Creation;
    public int ErrorCode;
    public bool CloseAttempted;
    public bool CloseOk;
    public int CloseErrorCode;
}

public sealed class R1BProcessStateInfo {
    public string State;      // Alive | Exited | Unknown
    public int ErrorCode;
    public uint WaitResult;
    public bool OpenProcessOk;
    public bool CloseAttempted;
    public bool CloseOk;
    public int CloseErrorCode;
}

public sealed class R1BProcessParentInfo {
    public bool Ok;
    public bool QueryFailed;
    public bool NotFound;
    public uint Pid;
    public uint ParentPid;
    public int ErrorCode;
    public int RawErrorCode;
    public bool CloseAttempted;
    public bool CloseOk;
    public int CloseErrorCode;
}

public static class R1BWin32 {
    public const uint WM_CLOSE = 0x0010;
    public const uint GENERIC_READ = 0x80000000;
    public const uint GENERIC_WRITE = 0x40000000;
    public const uint OPEN_EXISTING = 3;
    public const uint OPEN_ALWAYS = 4;
    public const uint FILE_ATTRIBUTE_NORMAL = 0x80;
    public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    public const uint SYNCHRONIZE = 0x00100000;
    public const uint WAIT_TIMEOUT = 0x00000102;
    public const uint TH32CS_SNAPPROCESS = 0x00000002;
    public const int ERROR_INVALID_PARAMETER = 87;
    public const int ERROR_NO_MORE_FILES = 18;
    public const int ERROR_NOT_FOUND = 1168;

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern void SetLastError(uint dwErrCode);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder className, int maxCount);

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    public static R1BWindowEnumResult GetTopLevelWindowsResult() {
        List<R1BWindowInfo> list = new List<R1BWindowInfo>();
        bool callbackError = false;
        SetLastError(0);
        bool enumOk = EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
            try {
                R1BWindowInfo w = new R1BWindowInfo();
                w.Hwnd = hWnd;
                uint pid;
                uint thread = GetWindowThreadProcessId(hWnd, out pid);
                w.Pid = pid;
                w.PidOk = (thread != 0);
                int tlen = GetWindowTextLength(hWnd);
                StringBuilder title = new StringBuilder(tlen + 2);
                GetWindowText(hWnd, title, title.Capacity);
                StringBuilder cls = new StringBuilder(256);
                GetClassName(hWnd, cls, cls.Capacity);
                RECT r;
                w.RectOk = GetWindowRect(hWnd, out r);
                w.Title = title.ToString();
                w.ClassName = cls.ToString();
                w.Visible = IsWindowVisible(hWnd);
                w.Left = r.Left;
                w.Top = r.Top;
                w.Right = r.Right;
                w.Bottom = r.Bottom;
                if (!w.PidOk || !w.RectOk) callbackError = true;
                list.Add(w);
            } catch (Exception) {
                callbackError = true;
            }
            return true;
        }, IntPtr.Zero);
        int enumError = enumOk ? 0 : Marshal.GetLastWin32Error();
        R1BWindowEnumResult result = new R1BWindowEnumResult();
        result.EnumOk = enumOk;
        result.ErrorCode = enumError;
        result.Windows = list.ToArray();
        result.Complete = enumOk && !callbackError;
        return result;
    }

    public static R1BWindowInfo[] GetTopLevelWindows() {
        return GetTopLevelWindowsResult().Windows;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr CreateFileW(
        string fileName, uint desiredAccess, uint shareMode, IntPtr securityAttributes,
        uint creationDisposition, uint flagsAndAttributes, IntPtr templateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetProcessTimes(
        IntPtr process, out long creationTime, out long exitTime,
        out long kernelTime, out long userTime);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    public static R1BProcessTimesInfo GetProcessTimesByPid(uint pid) {
        R1BProcessTimesInfo info = new R1BProcessTimesInfo();
        info.Ok = false;
        info.Creation = 0;
        info.ErrorCode = 0;
        IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h == IntPtr.Zero) {
            info.ErrorCode = Marshal.GetLastWin32Error();
            return info;
        }
        try {
            long c, e, k, u;
            if (GetProcessTimes(h, out c, out e, out k, out u)) {
                info.Ok = true;
                info.Creation = c;
            } else {
                info.ErrorCode = Marshal.GetLastWin32Error();
            }
        } finally {
            SetLastError(0);
            info.CloseAttempted = true;
            info.CloseOk = CloseHandle(h);
            info.CloseErrorCode = info.CloseOk ? 0 : Marshal.GetLastWin32Error();
        }
        return info;
    }

    public static R1BProcessStateInfo GetProcessState(uint pid) {
        R1BProcessStateInfo info = new R1BProcessStateInfo();
        info.OpenProcessOk = false;
        info.ErrorCode = 0;
        info.WaitResult = 0xFFFFFFFF;
        IntPtr h = OpenProcess(SYNCHRONIZE, false, pid);
        if (h == IntPtr.Zero) {
            info.ErrorCode = Marshal.GetLastWin32Error();
            info.State = (info.ErrorCode == ERROR_INVALID_PARAMETER) ? "Exited" : "Unknown";
            return info;
        }
        info.OpenProcessOk = true;
        try {
            uint w = WaitForSingleObject(h, 0);
            info.WaitResult = w;
            if (w == 0) {
                info.State = "Exited";
            } else if (w == WAIT_TIMEOUT) {
                info.State = "Alive";
            } else {
                info.State = "Unknown";
                info.ErrorCode = Marshal.GetLastWin32Error();
            }
        } finally {
            SetLastError(0);
            info.CloseAttempted = true;
            info.CloseOk = CloseHandle(h);
            info.CloseErrorCode = info.CloseOk ? 0 : Marshal.GetLastWin32Error();
        }
        return info;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct PROCESSENTRY32 {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);

    public static R1BProcessParentInfo GetProcessParent(uint pid) {
        R1BProcessParentInfo info = new R1BProcessParentInfo();
        info.Ok = false;
        info.QueryFailed = false;
        info.NotFound = false;
        info.Pid = pid;
        info.ParentPid = 0;
        info.ErrorCode = 0;
        info.RawErrorCode = 0;
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap.ToInt64() == -1) {
            info.ErrorCode = Marshal.GetLastWin32Error();
            info.RawErrorCode = info.ErrorCode;
            info.QueryFailed = true;
            return info;
        }
        try {
            PROCESSENTRY32 pe = new PROCESSENTRY32();
            pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            if (!Process32First(snap, ref pe)) {
                int e = Marshal.GetLastWin32Error();
                info.ErrorCode = e;
                info.RawErrorCode = e;
                if (e == ERROR_NO_MORE_FILES) {
                    info.NotFound = true;
                    info.ErrorCode = ERROR_NOT_FOUND;
                } else {
                    info.QueryFailed = true;
                }
                return info;
            }
            while (true) {
                if (pe.th32ProcessID == pid) {
                    info.Ok = true;
                    info.ParentPid = pe.th32ParentProcessID;
                    return info;
                }
                if (!Process32Next(snap, ref pe)) {
                    int e = Marshal.GetLastWin32Error();
                    info.ErrorCode = e;
                    info.RawErrorCode = e;
                    if (e == ERROR_NO_MORE_FILES) {
                        info.NotFound = true;
                        info.ErrorCode = ERROR_NOT_FOUND;
                    } else {
                        info.QueryFailed = true;
                    }
                    return info;
                }
            }
        } finally {
            SetLastError(0);
            info.CloseAttempted = true;
            info.CloseOk = CloseHandle(snap);
            info.CloseErrorCode = info.CloseOk ? 0 : Marshal.GetLastWin32Error();
        }
    }
}
"@
}

$script:R1BWin32 = @{
    WM_CLOSE              = [uint32]0x0010
    GENERIC_READ          = [uint32]2147483648
    GENERIC_WRITE         = [uint32]1073741824
    OPEN_EXISTING         = [uint32]3
    OPEN_ALWAYS           = [uint32]4
    FILE_ATTRIBUTE_NORMAL = [uint32]0x80
    ERROR_SHARING_VIOLATION = 32
}
