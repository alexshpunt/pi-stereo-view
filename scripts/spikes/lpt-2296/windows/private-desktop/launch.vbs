Option Explicit
If WScript.Arguments.Count <> 1 Then WScript.Quit 64
Dim shell, fs, root, q, ps, command
Set shell = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")
root = fs.GetParentFolderName(WScript.ScriptFullName)
ps = shell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
q = Chr(34)
command = q & ps & q & " -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " & q & root & "\runner.ps1" & q & " -Id " & q & WScript.Arguments(0) & q
WScript.Quit shell.Run(command, 0, True)
