"""Time and memory of an evaluation run, standard library only (Windows).

- Peak RAM: PeakWorkingSetSize of a process (this one, or a child started with subprocess.Popen,
  read after it exited while its handle is still open).
- Peak video memory: nvidia-smi polled every 0.5 s while the run lasts; the GPU's used memory minus
  what was used just before the run. Per-process numbers are not available under Windows' WDDM
  driver model, so anything else on the GPU at the same time counts too: run the evaluation with
  Cadence closed (it holds about 3.5 GB while its speech model is loaded).
"""
from __future__ import annotations

import ctypes
import shutil
import subprocess
import sys
import threading
import time
from ctypes import wintypes
from typing import Optional


class _PMC(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("PageFaultCount", wintypes.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


def peak_ram_mb(handle=None) -> Optional[float]:
    """Peak working set in MB of the process behind `handle` (a Popen's `_handle`), or of this one."""
    if sys.platform != "win32":
        return None
    try:
        psapi = ctypes.WinDLL("psapi")
        kernel32 = ctypes.WinDLL("kernel32")
        h = int(handle) if handle is not None else kernel32.GetCurrentProcess()
        pmc = _PMC()
        pmc.cb = ctypes.sizeof(_PMC)
        if not psapi.GetProcessMemoryInfo(wintypes.HANDLE(h), ctypes.byref(pmc), pmc.cb):
            return None
        return round(pmc.PeakWorkingSetSize / 1e6, 1)
    except Exception:  # noqa: BLE001
        return None


def _gpu_used_mb() -> Optional[float]:
    exe = shutil.which("nvidia-smi")
    if not exe:
        return None
    try:
        out = subprocess.run(
            [exe, "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=10,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ).stdout
        return float(out.strip().splitlines()[0])
    except Exception:  # noqa: BLE001
        return None


class VramPeak:
    """with VramPeak() as v: ...; v.peak_mb is the peak growth of used video memory (MB) or None."""

    def __init__(self, interval: float = 0.5):
        self.interval = interval
        self.base: Optional[float] = None
        self.max: Optional[float] = None
        self._stop = threading.Event()
        self._t: Optional[threading.Thread] = None

    def __enter__(self):
        self.base = _gpu_used_mb()
        self.max = self.base
        if self.base is not None:
            self._t = threading.Thread(target=self._poll, daemon=True)
            self._t.start()
        return self

    def _poll(self):
        while not self._stop.wait(self.interval):
            v = _gpu_used_mb()
            if v is not None and (self.max is None or v > self.max):
                self.max = v

    def __exit__(self, *exc):
        self._stop.set()
        if self._t:
            self._t.join(timeout=5)
        return False

    @property
    def peak_mb(self) -> Optional[float]:
        if self.base is None or self.max is None:
            return None
        return round(self.max - self.base, 1)


class Timer:
    def __enter__(self):
        self.t0 = time.perf_counter()
        return self

    def __exit__(self, *exc):
        self.seconds = round(time.perf_counter() - self.t0, 2)
        return False
