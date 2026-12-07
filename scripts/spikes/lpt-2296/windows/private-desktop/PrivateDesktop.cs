using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

// A private Win32 desktop (CreateDesktop, never switched to) for a native run that needs no real cursor and no foreground window.
// Derived from the LPT-2285 probe (herdr/lpt-2285-evidence/probe/PrivateDesktop.cs); only Run and AssertPrivate remain, the name
// pattern is this task's. The worker (Python) and everything it starts live on that desktop and in a kill-on-close job.
public static class PrivateDesktop
{
    const uint ReadObjects = 0x0001, DesktopAccess = 0x01ff;
    const uint Suspended = 0x00000004, NoWindow = 0x08000000;
    const uint KillOnClose = 0x2000, WaitObject = 0;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Startup
    {
        public uint Size;
        public string Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        public ushort Show, ReservedSize;
        public IntPtr ReservedPtr, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Child { public IntPtr Process, Thread; public uint Pid, Tid; }

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr devmode, uint flags, uint access, IntPtr security);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr OpenDesktop(string name, uint flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError = true)] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value, uint bytes, out uint needed);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string cwd, ref Startup startup, out Child child);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static Exception Win32(string operation) { return new Win32Exception(Marshal.GetLastWin32Error(), operation); }
    static void CheckName(string name)
    {
        if (!Regex.IsMatch(name, @"\Alpt-2296-win-[a-z0-9-]{1,30}\z")) throw new ArgumentException("Invalid private desktop name");
    }
    static string Name(IntPtr handle)
    {
        var name = new StringBuilder(160);
        uint needed;
        if (handle == IntPtr.Zero || !GetUserObjectInformation(handle, 2, name, (uint)name.Capacity * 2, out needed)) throw Win32("Get desktop/station name");
        return name.ToString();
    }
    static string InputName()
    {
        var input = OpenInputDesktop(0, false, ReadObjects);
        if (input == IntPtr.Zero) throw Win32("Open input desktop for identification");
        try { return Name(input); }
        finally { CloseDesktop(input); }
    }
    static void AssertStation()
    {
        if (Process.GetCurrentProcess().SessionId == 0 || !String.Equals(Name(GetProcessWindowStation()), "WinSta0", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Not in the interactive window station");
    }
    public static string AssertPrivate(string name)
    {
        CheckName(name);
        AssertStation();
        var current = Name(GetThreadDesktop(GetCurrentThreadId()));
        var input = InputName();
        if (current != name || !String.Equals(input, "Default", StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("Unexpected fixture or input desktop");
        return input;
    }

    static Child Start(string name, string image, string args, string cwd, bool suspended)
    {
        var startup = new Startup { Size = (uint)Marshal.SizeOf(typeof(Startup)), Desktop = @"WinSta0\" + name };
        var command = new StringBuilder('"' + image + '"' + " " + args);
        Child child;
        uint flags = NoWindow | (suspended ? Suspended : 0u);
        if (!CreateProcess(image, command, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, cwd, ref startup, out child)) throw Win32("Start child on explicit private desktop");
        return child;
    }

    /// Creates the desktop, starts `image args` on it inside a kill-on-close job and waits for it; returns its exit code.
    public static uint Run(string name, string image, string args, string cwd, uint timeoutMilliseconds)
    {
        CheckName(name);
        AssertStation();
        if (!String.Equals(InputName(), "Default", StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("Input desktop is not Default; no fixture was started");
        var existing = OpenDesktop(name, 0, false, ReadObjects);
        if (existing != IntPtr.Zero) {
            CloseDesktop(existing);
            throw new InvalidOperationException("Fixture desktop already exists");
        }
        var desktop = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, DesktopAccess, IntPtr.Zero);
        if (desktop == IntPtr.Zero) throw Win32("Create private desktop without switching");
        try {
            var job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw Win32("Create bounded fixture job");
            try {
                var limits = new ExtendedLimits { Basic = new BasicLimits { Flags = KillOnClose } };
                if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits)))) throw Win32("Set fixture job kill-on-close");
                var worker = Start(name, image, args, cwd, true);
                try {
                    if (!AssignProcessToJobObject(job, worker.Process)) {
                        var failure = Win32("Assign worker to fixture-only job");
                        TerminateProcess(worker.Process, 1);
                        throw failure;
                    }
                    if (ResumeThread(worker.Thread) == UInt32.MaxValue) throw Win32("Resume private desktop worker");
                    if (WaitForSingleObject(worker.Process, timeoutMilliseconds) != WaitObject) throw new TimeoutException("Private desktop worker exceeded deadline");
                    uint code;
                    if (!GetExitCodeProcess(worker.Process, out code)) throw Win32("Read private worker result");
                    return code;
                } finally { CloseHandle(worker.Thread); CloseHandle(worker.Process); }
            } finally { CloseHandle(job); }
        } finally { CloseDesktop(desktop); }
    }
}
