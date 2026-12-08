"""Visible desktop only, under desktop-lock.sh: real keystrokes and a temporary synthetic image.

Never bring another window to the foreground or modify a nonempty clipboard. Nothing on the clipboard is read or logged.
"""

from collections.abc import Iterator
from contextlib import contextmanager
import ctypes
from ctypes import wintypes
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


@contextmanager
def clipboard_image(window: Any) -> Iterator[bool]:
    """Set CF_DIB if the clipboard is empty; undo only our own clipboard change."""
    user = window.user
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    user.OpenClipboard.argtypes = [wintypes.HWND]
    user.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
    user.SetClipboardData.restype = wintypes.HANDLE
    user.GetClipboardSequenceNumber.restype = wintypes.DWORD
    kernel.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
    kernel.GlobalAlloc.restype = wintypes.HGLOBAL
    kernel.GlobalFree.argtypes = [wintypes.HGLOBAL]
    kernel.GlobalLock.argtypes = [wintypes.HGLOBAL]
    kernel.GlobalLock.restype = ctypes.c_void_p
    kernel.GlobalUnlock.argtypes = [wintypes.HGLOBAL]

    # BITMAPINFOHEADER, 2x2 BGR24 bottom-up with each row padded to a DWORD boundary.
    image = struct.pack("<IiiHHIIiiII", 40, 2, 2, 1, 24, 0, 16, 0, 0, 0, 0) + b"\x54\x90\x12\x16\x4e\xc0\0\0" * 2
    if not user.OpenClipboard(window.hwnd):
        raise ctypes.WinError(ctypes.get_last_error())
    installed = False
    try:
        if user.CountClipboardFormats() == 0:
            mem = kernel.GlobalAlloc(0x0002, len(image))  # GMEM_MOVEABLE
            if not mem:
                raise ctypes.WinError(ctypes.get_last_error())
            try:
                ptr = kernel.GlobalLock(mem)
                if not ptr:
                    raise ctypes.WinError(ctypes.get_last_error())
                ctypes.memmove(ptr, image, len(image))
                kernel.GlobalUnlock(mem)
                if not user.EmptyClipboard() or not user.SetClipboardData(8, mem):  # CF_DIB
                    raise ctypes.WinError(ctypes.get_last_error())
                installed = True  # ownership passed to the OS
            finally:
                if not installed:
                    kernel.GlobalFree(mem)
    finally:
        user.CloseClipboard()
    sequence = user.GetClipboardSequenceNumber()
    try:
        yield installed
    finally:
        if installed and user.OpenClipboard(window.hwnd):
            try:
                if user.GetClipboardSequenceNumber() == sequence:
                    user.EmptyClipboard()
            finally:
                user.CloseClipboard()
