' ClipRead hidden launcher — starts clipread_host.exe with NO console window.
'
' Usage: double-click this file (or the desktop shortcut "ClipRead.lnk").
' Quit:  close the ClipRead Edge window — the host detects the root Edge
'        process exit and runs full cleanup by itself (runProduct loop:
'        while (serverRunning() && edgeRootAlive())). Console Ctrl+C is not
'        needed; the hidden console still receives printf output, and the
'        real log is written to %LOCALAPPDATA%\ClipRead\run\host.log.
'
' WScript.Shell.Run window style 0 = SW_HIDE: the child console window is
' created hidden (no flash), stdout stays valid, no product code changes —
' the Stage-1 frozen startup/cleanup paths in main.cpp remain untouched.
Option Explicit
Dim sh, exe
Set sh = CreateObject("WScript.Shell")
exe = "C:\py--projects\ClipRead\app\build\Release\clipread_host.exe"
sh.Run """" & exe & """", 0, False
