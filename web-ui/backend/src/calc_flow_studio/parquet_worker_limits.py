"""Install the converter's process limit before it reads uploaded data."""

from __future__ import annotations

import os
import sys
from pathlib import Path

_ADDRESS_SPACE_HEADROOM = 192 * 1024 * 1024
_WINDOWS_COMMIT_LIMIT = 512 * 1024 * 1024


def apply_memory_limit() -> None:
    if sys.platform == "win32":
        _limit_windows_commit()
        return

    if sys.platform not in {"linux", "darwin"}:
        raise OSError("No Parquet worker memory limit for this platform")

    import resource

    if sys.platform == "darwin":
        mapped = _macos_address_space()
    else:
        pages = int(Path("/proc/self/statm").read_text().split()[0])
        mapped = pages * os.sysconf("SC_PAGE_SIZE")

    # Imports already reserve address space. Bound additional mappings and
    # respect any stricter limit inherited from the service.
    soft, _ = resource.getrlimit(resource.RLIMIT_AS)
    limit = mapped + _ADDRESS_SPACE_HEADROOM
    if soft != resource.RLIM_INFINITY:
        limit = min(limit, soft)
    resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
    if sys.platform == "darwin":
        _check_macos_enforcement()


def _macos_address_space() -> int:
    import ctypes as ct

    class ProcTaskInfo(ct.Structure):
        # struct proc_taskinfo starts with pti_virtual_size. The remaining
        # fixed-width fields are required for the system call's buffer size.
        _fields_ = [
            ("virtual_size", ct.c_uint64),
            ("other_sizes_and_times", ct.c_uint64 * 5),
            ("counters", ct.c_int32 * 12),
        ]

    proc_pidinfo = ct.CDLL("/usr/lib/libproc.dylib", use_errno=True).proc_pidinfo
    proc_pidinfo.argtypes = (
        ct.c_int,
        ct.c_int,
        ct.c_uint64,
        ct.c_void_p,
        ct.c_int,
    )
    proc_pidinfo.restype = ct.c_int
    proc_pidtaskinfo = 4
    info = ProcTaskInfo()
    size = ct.sizeof(info)
    count = proc_pidinfo(os.getpid(), proc_pidtaskinfo, 0, ct.byref(info), size)
    if count != size or not info.virtual_size:
        raise OSError("Could not read the worker's macOS virtual memory size")
    return info.virtual_size


def _check_macos_enforcement() -> None:
    import errno
    import mmap

    # A mapping above the available headroom must fail even on systems that
    # accept setrlimit without enforcing it. The probe touches no pages.
    try:
        with mmap.mmap(-1, 2 * _ADDRESS_SPACE_HEADROOM):
            pass
    except OSError as error:
        if error.errno == errno.ENOMEM:
            return
        raise
    raise OSError("macOS did not enforce the worker's address-space limit")


def _limit_windows_commit() -> None:
    import ctypes as ct
    from ctypes import wintypes as wt

    class BasicLimitInformation(ct.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ct.c_int64),
            ("PerJobUserTimeLimit", ct.c_int64),
            ("LimitFlags", wt.DWORD),
            ("MinimumWorkingSetSize", ct.c_size_t),
            ("MaximumWorkingSetSize", ct.c_size_t),
            ("ActiveProcessLimit", wt.DWORD),
            ("Affinity", ct.c_size_t),
            ("PriorityClass", wt.DWORD),
            ("SchedulingClass", wt.DWORD),
        ]

    class ExtendedLimitInformation(ct.Structure):
        _fields_ = [
            ("BasicLimitInformation", BasicLimitInformation),
            ("IoInfo", ct.c_uint64 * 6),  # IO_COUNTERS
            ("ProcessMemoryLimit", ct.c_size_t),
            ("JobMemoryLimit", ct.c_size_t),
            ("PeakProcessMemoryUsed", ct.c_size_t),
            ("PeakJobMemoryUsed", ct.c_size_t),
        ]

    kernel = ct.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = (ct.c_void_p, wt.LPCWSTR)
    kernel.CreateJobObjectW.restype = wt.HANDLE
    kernel.SetInformationJobObject.argtypes = (
        wt.HANDLE,
        ct.c_int,
        ct.c_void_p,
        wt.DWORD,
    )
    kernel.SetInformationJobObject.restype = wt.BOOL
    kernel.GetCurrentProcess.argtypes = ()
    kernel.GetCurrentProcess.restype = wt.HANDLE
    kernel.AssignProcessToJobObject.argtypes = (wt.HANDLE, wt.HANDLE)
    kernel.AssignProcessToJobObject.restype = wt.BOOL
    kernel.CloseHandle.argtypes = (wt.HANDLE,)
    kernel.CloseHandle.restype = wt.BOOL

    process_memory_limit = 0x00000100  # JOB_OBJECT_LIMIT_PROCESS_MEMORY
    extended_information = 9  # JobObjectExtendedLimitInformation
    limits = ExtendedLimitInformation()
    limits.BasicLimitInformation.LimitFlags = process_memory_limit
    limits.ProcessMemoryLimit = _WINDOWS_COMMIT_LIMIT
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ct.WinError(ct.get_last_error())
    try:
        if not kernel.SetInformationJobObject(
            job, extended_information, ct.byref(limits), ct.sizeof(limits)
        ):
            raise ct.WinError(ct.get_last_error())
        if not kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess()):
            raise ct.WinError(ct.get_last_error())
    finally:
        # The active worker keeps the Job Object and its limits alive.
        kernel.CloseHandle(job)
