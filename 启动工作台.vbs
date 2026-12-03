Option Explicit
' Personal Workbench - hidden launcher.
' Runs the .NET (PowerShell/WinForms) tray launcher without a console window.
Dim fso, shell, here, ps1, exe, cmd

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

here = fso.GetParentFolderName(WScript.ScriptFullName)
exe = here & "\WorkbenchTray.exe"
ps1 = here & "\tray-launcher\WorkbenchTray.ps1"

' Prefer the native .NET exe when it has been compiled.
If fso.FileExists(exe) Then
  shell.CurrentDirectory = here
  shell.Run """" & exe & """", 0, False
  WScript.Quit 0
End If

If Not fso.FileExists(ps1) Then
  MsgBox "WorkbenchTray.exe / tray-launcher\WorkbenchTray.ps1 not found.", 48, "Personal Workbench"
  WScript.Quit 1
End If

shell.CurrentDirectory = here
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """"
' 0 = hidden window, False = do not wait
shell.Run cmd, 0, False
