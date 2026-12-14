# ClipRead Stage 1 Part 3 - clipboard helper ("another application" role)
#
# This helper deliberately lives OUTSIDE app/ because the frozen acceptance #9
# requires zero occurrences of the Win32 clipboard-write identifiers in app/.
# It is only a test fixture that simulates what other applications may do.
#
# IMPORTANT (measured on this machine): OpenClipboard(IntPtr.Zero) does NOT
# exclude other processes -- a second process can still open and read the
# clipboard. A real HWND owner is required for genuine mutual exclusion
# (second process then gets ERROR_ACCESS_DENIED). All actions below therefore
# own the clipboard through a hidden window.
#
# Actions (every action ends by posting one WM_CLIPBOARDUPDATE after the
# clipboard is released, so the host really executes its read path; otherwise
# an "unchanged text" assertion could pass simply because nothing was read):
#   hold          write text, hold ~HoldMs, inject an update DURING the hold
#                 -> host retries bridge the short lock (transient contention)
#   empty         write empty text (CF_UNICODETEXT present, length 0)
#   clear         EmptyClipboard (no text format at all)
#   filelist      CF_HDROP only (non-text content)
#   denywritetext write text, inject an update DURING the hold (all 5 read
#                 retries must fail), release, then post another update
#                 -> the later read must succeed with the new text, which
#                    proves the mid-hold read failure was not a dedupe

param(
  [ValidateSet("hold", "empty", "clear", "filelist", "denywritetext")]
  [string]$Action = "hold",
  [string]$Text = "",
  [string]$Path = "",
  [int]$HoldMs = 40
)

$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class ClipLocker {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool OpenClipboard(IntPtr hWndNewOwner);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool CloseClipboard();
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool EmptyClipboard();
    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr GlobalLock(IntPtr hMem);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GlobalUnlock(IntPtr hMem);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr FindWindowEx(IntPtr hWndParent, IntPtr hWndChildAfter, string lpszClass, string lpszWindow);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateWindowExW(int exStyle, string cls, string name, int style,
        int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool DestroyWindow(IntPtr hWnd);

    const uint CF_UNICODETEXT = 13;
    const uint CF_HDROP = 15;
    const uint GMEM_MOVEABLE = 0x0002;
    const uint GMEM_ZEROINIT = 0x0040;
    const uint WM_CLIPBOARDUPDATE = 0x031D;

    static IntPtr MakeWindow() {
        // System class, no registration, never shown, no message pump needed.
        return CreateWindowExW(0, "STATIC", null, 0, 0, 0, 0, 0,
                               IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    }

    // Fresh clipboard acquisitions can lose a race with another app momentarily;
    // retry briefly so the fixture itself is not flaky (the contention under test
    // is the hold that follows, not this open).
    static bool OpenWithRetry(IntPtr w) {
        for (int i = 0; i < 10; ++i) {
            if (OpenClipboard(w)) return true;
            Thread.Sleep(20);
        }
        return false;
    }

    static int PostUpdate() {
        int posted = 0;
        IntPtr parent = new IntPtr(-3);   // HWND_MESSAGE
        IntPtr child = IntPtr.Zero;
        while ((child = FindWindowEx(parent, child, "ClipReadClipListenerWnd", null)) != IntPtr.Zero) {
            if (PostMessage(child, WM_CLIPBOARDUPDATE, IntPtr.Zero, IntPtr.Zero)) posted++;
        }
        return posted;
    }

    // Caller must own the clipboard.
    static void SetTextLocked(string text) {
        IntPtr h = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, (UIntPtr)((text.Length + 1) * 2));
        if (h == IntPtr.Zero) return;
        IntPtr p = GlobalLock(h);
        if (p == IntPtr.Zero) return;
        if (text.Length > 0) {
            char[] chars = text.ToCharArray();
            Marshal.Copy(chars, 0, p, chars.Length);
        }
        GlobalUnlock(h);
        SetClipboardData(CF_UNICODETEXT, h);   // system owns h after this call
    }

    // Caller must own the clipboard.
    static void SetFileListLocked(string path) {
        byte[] list = System.Text.Encoding.Unicode.GetBytes(path + "\0\0");
        int size = 20 + list.Length;   // DROPFILES header + wide list
        IntPtr h = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, (UIntPtr)size);
        if (h == IntPtr.Zero) return;
        IntPtr p = GlobalLock(h);
        if (p == IntPtr.Zero) return;
        Marshal.WriteInt32(p, 0, 20);   // pFiles
        Marshal.WriteInt32(p, 16, 1);   // fWide = TRUE
        Marshal.Copy(list, 0, (IntPtr)((long)p + 20), list.Length);
        GlobalUnlock(h);
        SetClipboardData(CF_HDROP, h);
    }

    static int ReleaseAndNotify() {
        CloseClipboard();
        int after = PostUpdate();   // read path now succeeds and sees the content
        return after;
    }

    public static int HoldWrite(string text, int holdMs, bool injectDuring, bool notifyAfter) {
        IntPtr w = MakeWindow();
        if (w == IntPtr.Zero) return -1;
        if (!OpenWithRetry(w)) { DestroyWindow(w); return -2; }
        int during = 0;
        int after = 0;
        try {
            EmptyClipboard();
            SetTextLocked(text);
            if (injectDuring) during = PostUpdate();
            Thread.Sleep(holdMs);
            if (notifyAfter) after = ReleaseAndNotify();
            else CloseClipboard();
            Console.WriteLine("holdwrite during=" + during + " after=" + after +
                              " holdMs=" + holdMs + " len=" + text.Length);
        } finally {
            DestroyWindow(w);
        }
        return injectDuring ? during : after;
    }

    public static int ClearNotify(int holdMs) {
        IntPtr w = MakeWindow();
        if (w == IntPtr.Zero) return -1;
        if (!OpenWithRetry(w)) { DestroyWindow(w); return -2; }
        try {
            EmptyClipboard();
            Thread.Sleep(holdMs);
            int after = ReleaseAndNotify();
            Console.WriteLine("clear after=" + after);
            return after;
        } finally {
            DestroyWindow(w);
        }
    }

    public static int FileListNotify(string path) {
        IntPtr w = MakeWindow();
        if (w == IntPtr.Zero) return -1;
        if (!OpenWithRetry(w)) { DestroyWindow(w); return -2; }
        try {
            EmptyClipboard();
            SetFileListLocked(path);
            int after = ReleaseAndNotify();
            Console.WriteLine("filelist after=" + after);
            return after;
        } finally {
            DestroyWindow(w);
        }
    }

    // Strong C3 shape: write NEW text while holding, inject during the hold
    // (host read must fail), release, then notify again (host read must succeed).
    public static int WriteDenyNotify(string text, int holdMs) {
        IntPtr w = MakeWindow();
        if (w == IntPtr.Zero) return -1;
        if (!OpenWithRetry(w)) { DestroyWindow(w); return -2; }
        try {
            EmptyClipboard();
            SetTextLocked(text);
            int during = PostUpdate();
            Thread.Sleep(holdMs);
            int after = ReleaseAndNotify();
            Console.WriteLine("denywritetext during=" + during + " after=" + after +
                              " holdMs=" + holdMs + " len=" + text.Length);
            return during;
        } finally {
            DestroyWindow(w);
        }
    }
}
"@

switch ($Action) {
  "hold"          { $ok = ([ClipLocker]::HoldWrite($Text, $HoldMs, $true,  $false) -ge 1) }
  "empty"         { $ok = ([ClipLocker]::HoldWrite("",   $HoldMs, $false, $true)  -ge 1) }
  "clear"         { $ok = ([ClipLocker]::ClearNotify($HoldMs)  -ge 1) }
  "filelist"      { $ok = ([ClipLocker]::FileListNotify($Path) -ge 1) }
  "denywritetext" { $ok = ([ClipLocker]::WriteDenyNotify($Text, $HoldMs) -ge 1) }
}

if (-not $ok) { Write-Output "helper failed: $Action"; exit 2 }
Write-Output "helper ok: $Action holdMs=$HoldMs len=$($Text.Length)"
exit 0
