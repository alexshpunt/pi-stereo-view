"""Visible desktop only, under desktop-lock.sh: real keystrokes and a temporary synthetic image.

Only the owned App is focused. Clipboard data is kept as opaque native handles in memory and is never logged.
"""

from collections.abc import Iterator, Set
from contextlib import contextmanager
import ctypes
from ctypes import wintypes
import os
import struct
import time
from typing import Any


def focus_isolated(window: Any) -> None:
    user = window.user
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    user.GetForegroundWindow.restype = wintypes.HWND
    user.SetForegroundWindow.argtypes = [wintypes.HWND]
    user.BringWindowToTop.argtypes = [wintypes.HWND]
    user.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
    user.ShowWindowAsync.argtypes = [wintypes.HWND, ctypes.c_int]
    user.IsIconic.argtypes = [wintypes.HWND]
    user.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    user.OpenInputDesktop.restype = wintypes.HANDLE
    user.CloseDesktop.argtypes = [wintypes.HANDLE]
    user.GetThreadDesktop.argtypes = [wintypes.DWORD]
    user.GetThreadDesktop.restype = wintypes.HANDLE
    user.GetUserObjectInformationW.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]

    def name(desktop: int) -> str:
        value = ctypes.create_unicode_buffer(256)
        size = wintypes.DWORD()
        ok = desktop and user.GetUserObjectInformationW(desktop, 2, value, ctypes.sizeof(value), ctypes.byref(size))
        return value.value if ok else ""

    current_thread = kernel.GetCurrentThreadId()
    input_desktop = user.OpenInputDesktop(0, False, 1)  # DESKTOP_READOBJECTS
    try:
        active = name(input_desktop)
        attached = name(user.GetThreadDesktop(current_thread))
    finally:
        if input_desktop:
            user.CloseDesktop(input_desktop)
    if active.lower() != "default" or active.casefold() != attached.casefold():
        raise RuntimeError(f"No OS input: desktop is locked, inactive, or unavailable (driver={attached!r}, input={active!r}).")
    if window.owner(window.hwnd) != window.pid:
        raise RuntimeError("Refusing input: test window ownership changed.")
    if user.GetForegroundWindow() == window.hwnd:
        return
    if user.IsIconic(window.hwnd):
        user.ShowWindowAsync(window.hwnd, 9)  # SW_RESTORE
    user.SetForegroundWindow(window.hwnd)
    time.sleep(0.2)
    if user.GetForegroundWindow() == window.hwnd:
        return
    foreground = user.GetForegroundWindow()
    thread = user.GetWindowThreadProcessId(foreground, None) if foreground else 0
    connected = thread and thread != current_thread and user.AttachThreadInput(current_thread, thread, True)
    try:
        if connected and window.owner(window.hwnd) == window.pid:
            user.BringWindowToTop(window.hwnd)
            user.SetForegroundWindow(window.hwnd)
    finally:
        if connected:
            user.AttachThreadInput(current_thread, thread, False)
    time.sleep(0.2)
    if user.GetForegroundWindow() != window.hwnd:
        raise RuntimeError("The isolated App could not take foreground; no OS keys were sent.")


def chord(window: Any, *virtual_keys: int) -> None:
    focus_isolated(window)
    user = window.user
    user.keybd_event.argtypes = [wintypes.BYTE, wintypes.BYTE, wintypes.DWORD, ctypes.c_size_t]
    held = []
    try:
        for key in virtual_keys:
            if user.GetForegroundWindow() != window.hwnd:
                raise RuntimeError("The isolated App lost foreground during input.")
            user.keybd_event(key, 0, 0, 0)
            held.append(key)
            time.sleep(0.03)
    finally:
        for key in reversed(held):
            user.keybd_event(key, 0, 2, 0)
    time.sleep(0.6)


CF_DIB = 8
GMEM_MOVEABLE = 0x0002
# Formats backed by independent HGLOBALs. Refuse OLE objects and private formats whose data may refer to an owning process.
SAFE_FORMATS = frozenset({1, CF_DIB, 7, 13, 16, 17})  # ANSI/OEM/Unicode text, locale, DIB and DIBV5.
MONITOR_EXCLUSION = "ExcludeClipboardContentFromMonitorProcessing"
SAFE_REGISTERED = ("HTML Format", "Rich Text Format", "PNG", MONITOR_EXCLUSION,
                   "CanIncludeInClipboardHistory", "CanUploadToCloudClipboard")


class ClipboardUnavailable(RuntimeError):
    """The clipboard was not changed; retry when its existing data can be backed up."""


class Clipboard:
    def __init__(self, window: Any) -> None:
        self.hwnd: int = window.hwnd
        if window.owner(self.hwnd) != window.pid:
            raise RuntimeError("Refusing clipboard access: test window ownership changed.")
        self.user: Any = window.user
        self.kernel: Any = ctypes.WinDLL("kernel32", use_last_error=True)
        self.ole: Any = ctypes.WinDLL("ole32", use_last_error=True)
        self.user.OpenClipboard.argtypes = [wintypes.HWND]
        self.user.EnumClipboardFormats.argtypes = [wintypes.UINT]
        self.user.EnumClipboardFormats.restype = wintypes.UINT
        self.user.GetClipboardFormatNameW.argtypes = [wintypes.UINT, wintypes.LPWSTR, ctypes.c_int]
        self.user.GetClipboardData.argtypes = [wintypes.UINT]
        self.user.GetClipboardData.restype = wintypes.HANDLE
        self.user.GetClipboardOwner.restype = wintypes.HWND
        self.user.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
        self.user.SetClipboardData.restype = wintypes.HANDLE
        self.user.RegisterClipboardFormatW.argtypes = [wintypes.LPCWSTR]
        self.user.RegisterClipboardFormatW.restype = wintypes.UINT
        self.kernel.GlobalSize.argtypes = [wintypes.HGLOBAL]
        self.kernel.GlobalSize.restype = ctypes.c_size_t
        self.kernel.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
        self.kernel.GlobalAlloc.restype = wintypes.HGLOBAL
        self.kernel.GlobalFree.argtypes = [wintypes.HGLOBAL]
        self.kernel.GlobalFree.restype = wintypes.HGLOBAL
        self.kernel.GlobalLock.argtypes = [wintypes.HGLOBAL]
        self.kernel.GlobalLock.restype = ctypes.c_void_p
        self.kernel.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
        self.ole.OleDuplicateData.argtypes = [wintypes.HANDLE, wintypes.WORD, wintypes.UINT]
        self.ole.OleDuplicateData.restype = wintypes.HANDLE

    @contextmanager
    def opened(self, *, restoring: bool = False) -> Iterator[None]:
        deadline = time.monotonic() + (5 if restoring else 0)
        while not self.user.OpenClipboard(self.hwnd):
            if time.monotonic() >= deadline:
                if restoring:
                    raise RuntimeError("Clipboard remained busy during restoration.")
                raise ClipboardUnavailable("Clipboard is busy; left it untouched.")
            time.sleep(0.05)
        try:
            yield
        finally:
            self.user.CloseClipboard()

    def allocate(self, data: bytes) -> int:
        handle = self.kernel.GlobalAlloc(GMEM_MOVEABLE, len(data))
        if not handle:
            raise ctypes.WinError(ctypes.get_last_error())
        pointer = self.kernel.GlobalLock(handle)
        if not pointer:
            self.kernel.GlobalFree(handle)
            raise ctypes.WinError(ctypes.get_last_error())
        ctypes.memmove(pointer, data, len(data))
        self.kernel.GlobalUnlock(handle)
        return handle

    def formats(self) -> list[int]:
        formats: list[int] = []
        fmt = 0
        while True:
            ctypes.set_last_error(0)
            fmt = self.user.EnumClipboardFormats(fmt)
            if not fmt:
                if ctypes.get_last_error():
                    raise ClipboardUnavailable("Could not enumerate clipboard formats; left it untouched.")
                return formats
            formats.append(fmt)

    def format_name(self, fmt: int) -> str:
        known = {2: "CF_BITMAP", CF_DIB: "CF_DIB", 17: "CF_DIBV5", 13: "CF_UNICODETEXT", 16: "CF_LOCALE"}
        if fmt < 0xC000:
            return known.get(fmt, f"Standard format {fmt}")
        name = ctypes.create_unicode_buffer(256)
        self.user.GetClipboardFormatNameW(fmt, name, len(name))
        return name.value or f"Registered format {fmt}"

    def snapshot(self, allowed: Set[int], result: dict[int, int]) -> None:
        formats = self.formats()
        if not set(formats) <= allowed:
            raise ClipboardUnavailable("Clipboard contains an unsupported format; left it untouched.")
        for fmt in formats:
            handle = self.user.GetClipboardData(fmt)
            duplicate = handle and self.ole.OleDuplicateData(handle, fmt, GMEM_MOVEABLE)
            if not duplicate:
                raise ClipboardUnavailable("Could not copy every clipboard format; left it untouched.")
            result[fmt] = duplicate

    def owns_marker(self, fmt: int, marker: bytes) -> bool:
        # Windows can synthesize more image formats, so the sequence number alone is not an ownership check.
        if self.user.GetClipboardOwner() != self.hwnd:
            return False
        handle = self.user.GetClipboardData(fmt)
        if not handle or self.kernel.GlobalSize(handle) < len(marker):
            return False
        pointer = self.kernel.GlobalLock(handle)
        if not pointer:
            return False
        try:
            return ctypes.string_at(pointer, len(marker)) == marker
        finally:
            self.kernel.GlobalUnlock(handle)

    def replace(self, handles: dict[int, int]) -> None:
        if not self.user.EmptyClipboard():
            raise ctypes.WinError(ctypes.get_last_error())
        failed = 0
        for fmt, handle in list(handles.items()):
            if self.user.SetClipboardData(fmt, handle):
                del handles[fmt]  # Windows owns this handle now.
            else:
                failed = ctypes.get_last_error() or 1
        if failed:
            raise ctypes.WinError(failed)


@contextmanager
def clipboard_image(window: Any, *, overwrite: bool = False) -> Iterator[list[str]]:
    """Use a synthetic bitmap, then restore the backup or empty the clipboard after an authorized overwrite."""
    clipboard = Clipboard(window)
    user = clipboard.user
    registered: dict[str, int] = {name: user.RegisterClipboardFormatW(name) for name in SAFE_REGISTERED}
    if not all(registered.values()):
        raise ClipboardUnavailable("Could not register safe clipboard formats; left it untouched.")
    # BITMAPINFOHEADER: 2×2 BGR24 bottom-up, each row padded to a DWORD boundary.
    image = struct.pack("<IiiHHIIiiII", 40, 2, 2, 1, 24, 0, 16, 0, 0, 0, 0) + b"\x54\x90\x12\x16\x4e\xc0\0\0" * 2
    old: dict[int, int] = {}
    temporary: dict[int, int] = {}
    marker_format = registered[MONITOR_EXCLUSION]
    marker = os.urandom(16)
    try:
        temporary[marker_format] = clipboard.allocate(marker)
        temporary[CF_DIB] = clipboard.allocate(image)
        with clipboard.opened():
            formats = [clipboard.format_name(fmt) for fmt in clipboard.formats()] if overwrite else []
            if not overwrite:
                clipboard.snapshot(SAFE_FORMATS | set(registered.values()), old)
            try:
                clipboard.replace(temporary)
                if not clipboard.owns_marker(marker_format, marker):
                    raise OSError("Temporary clipboard ownership could not be confirmed.")
            except OSError:
                clipboard.replace(old)
                raise
        try:
            yield formats
        finally:
            with clipboard.opened(restoring=True):
                if not clipboard.owns_marker(marker_format, marker):
                    raise ClipboardUnavailable("Clipboard changed during the test; newer contents left untouched.")
                clipboard.replace(old)
                if overwrite and clipboard.formats():
                    raise RuntimeError("The clipboard was not empty after removing the test bitmap.")
    finally:
        for handle in (*old.values(), *temporary.values()):
            clipboard.kernel.GlobalFree(handle)
