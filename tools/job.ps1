param(
  [Parameter(Mandatory = $true)][int]$TargetPid,
  [int]$MemoryMB = 0,
  [int]$CpuPercent = 0
)

$ErrorActionPreference = 'Stop'

$source = @'
using System;
using System.Runtime.InteropServices;

public static class PanelJobLimit
{
    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_CPU_RATE_CONTROL_INFORMATION
    {
        public uint ControlFlags;
        public uint CpuRate;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_CPU_RATE_CONTROL_INFORMATION info, uint length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    public static string Apply(int pid, int memoryMB, int cpuPercent)
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return "CreateJobObject: " + Marshal.GetLastWin32Error();

        try
        {
            if (memoryMB > 0)
            {
                var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                info.BasicLimitInformation.LimitFlags = 0x00000100 | 0x00000200; // process + job memory
                ulong bytes = (ulong)memoryMB * 1024UL * 1024UL;
                info.ProcessMemoryLimit = (UIntPtr)bytes;
                info.JobMemoryLimit = (UIntPtr)bytes;
                if (!SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(info)))
                    return "memory limit: " + Marshal.GetLastWin32Error();
            }

            if (cpuPercent > 0)
            {
                var cpu = new JOBOBJECT_CPU_RATE_CONTROL_INFORMATION();
                cpu.ControlFlags = 0x1 | 0x4; // ENABLE | HARD_CAP
                cpu.CpuRate = (uint)Math.Max(1, Math.Min(100, cpuPercent)) * 100u;
                if (!SetInformationJobObject(job, 15, ref cpu, (uint)Marshal.SizeOf(cpu)))
                    return "cpu limit: " + Marshal.GetLastWin32Error();
            }

            IntPtr process = OpenProcess(0x0100 | 0x0001, false, pid); // SET_QUOTA | TERMINATE
            if (process == IntPtr.Zero) return "OpenProcess: " + Marshal.GetLastWin32Error();
            try
            {
                if (!AssignProcessToJobObject(job, process))
                    return "AssignProcessToJobObject: " + Marshal.GetLastWin32Error();
            }
            finally
            {
                CloseHandle(process);
            }
            return "OK";
        }
        finally
        {
            CloseHandle(job);
        }
    }
}
'@

Add-Type -TypeDefinition $source -Language CSharp
$result = [PanelJobLimit]::Apply($TargetPid, $MemoryMB, $CpuPercent)
if ($result -ne 'OK') {
  Write-Error $result
  exit 1
}
Write-Output "JOB_OK pid=$TargetPid memory_mb=$MemoryMB cpu_percent=$CpuPercent"
