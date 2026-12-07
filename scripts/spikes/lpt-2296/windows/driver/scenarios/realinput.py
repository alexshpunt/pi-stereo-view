"""Item 7 with REAL keyboard input (keybd_event), on the visible desktop: arrows and Shift+arrows on the focused title bar of the answer window.

The caller holds the desktop lock. Result: <out>/real-input.json (rect of the answer window before/after every key) and shots.
"""
import ctypes
import json
import time

U = ctypes.windll.user32
VK = {"left": 0x25, "up": 0x26, "right": 0x27, "down": 0x28, "home": 0x24, "shift": 0x10}
KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP = 1, 2


def tap(vk: int, extended: bool = True) -> None:
    flags = KEYEVENTF_EXTENDEDKEY if extended else 0
    scan = U.MapVirtualKeyW(vk, 0)
    U.keybd_event(vk, scan, flags, 0)
    time.sleep(0.06)
    U.keybd_event(vk, scan, flags | KEYEVENTF_KEYUP, 0)


def chord(name: str, shift: bool) -> None:
    if shift:
        U.keybd_event(VK["shift"], 0x2A, 0, 0)
        time.sleep(0.15)
    tap(VK[name])
    time.sleep(0.15)
    if shift:
        U.keybd_event(VK["shift"], 0x2A, KEYEVENTF_KEYUP, 0)


def run(H) -> None:
    res = {"steps": []}
    hwnd = H.window.hwnd

    def rect():
        s = H.state()
        win = s["kit"]["wins"].get("answer")
        return dict(win["rect"]) if win and win.get("open") else None

    def hover():
        cw, ch = H.window.client()
        sc = H.window.scale
        for p in [(100, 150), (min(900, cw / sc - 60), min(540, ch / sc - 60)), (300, 120)]:
            H.window.move(*p)
            time.sleep(0.35)

    def foreground() -> bool:
        U.ShowWindow(hwnd, 9)
        U.SetForegroundWindow(hwnd)
        time.sleep(0.5)
        if U.GetForegroundWindow() != hwnd:  # the documented fallback: minimize and restore
            U.ShowWindow(hwnd, 6)
            time.sleep(0.5)
            U.ShowWindow(hwnd, 9)
            U.SetForegroundWindow(hwnd)
            time.sleep(0.8)
        return U.GetForegroundWindow() == hwnd

    hover()
    res["foreground"] = foreground()
    res["clientPx"] = H.window.client()
    res["viewportDip"] = H.state()["viewport"]
    hover()
    r = H.state()["rects"]["open-answer"]
    H.window.click(r["x"] + r["w"] / 2, r["y"] + r["h"] / 2)
    time.sleep(1.5)
    a = rect()
    res["opened"] = a
    H.window.click(a["x"] + 90, a["y"] + 18)  # a press on the title focuses it (no move: no drag)
    time.sleep(0.8)
    res["foregroundAfterClick"] = U.GetForegroundWindow() == hwnd
    res["titleFocusedHint"] = H.state()["rootFocused"]
    print(H.shot("real-before"), flush=True)
    for name, shift in [("left", False), ("right", False), ("down", False), ("up", False),
                        ("right", True), ("left", True), ("down", True), ("up", True), ("down", True), ("down", True), ("up", True), ("home", False)]:
        before = rect()
        # Real keys go to whatever window is in the foreground: send only while ours is, never to someone else's window.
        if U.GetForegroundWindow() != hwnd and not foreground():
            res["steps"].append({"key": ("shift+" if shift else "") + name, "skipped": "the App window was not in the foreground"})
            print(res["steps"][-1], flush=True)
            continue
        chord(name, shift)
        time.sleep(0.9)
        after = rect()
        events = [(e["name"], e.get("key"), e.get("modifiers"), e.get("reason")) for e in H.state()["kit"]["log"][-4:]]
        res["steps"].append({"key": ("shift+" if shift else "") + name, "before": before, "after": after, "log": events})
        print(res["steps"][-1], flush=True)
    print(H.shot("real-after"), flush=True)
    (H.out / "real-input.json").write_text(json.dumps(res, indent=1), encoding="utf-8")
