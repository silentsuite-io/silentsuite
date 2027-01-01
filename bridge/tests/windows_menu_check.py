"""Interactive Windows runner check for the optional source tray."""
import ctypes
import time

from pystray._win32 import win32
from silentsuite_bridge import tray, web


def wait(condition):
    end = time.monotonic() + 15
    while not condition():
        assert time.monotonic() < end, "Windows menu did not reach expected state"
        time.sleep(0.1)


class GuiInfo(ctypes.Structure):
    _fields_ = [("size", ctypes.c_uint), ("flags", ctypes.c_uint),
                ("handles", ctypes.c_void_p * 6), ("rect", ctypes.c_long * 4)]


def menu_open():
    info = GuiInfo()
    info.size = ctypes.sizeof(info)
    assert ctypes.windll.user32.GetGUIThreadInfo(thread.native_id, ctypes.byref(info))
    return bool(info.flags & 0x10)  # GUI_POPUPMENUMODE


def open_menu():
    win32.PostMessage(icon._hwnd, win32.WM_NOTIFY, 0, win32.WM_RBUTTONUP)
    wait(menu_open)


def dismiss():
    assert menu_open()
    ctypes.windll.user32.keybd_event(0x1B, 0, 0, 0)  # Escape
    ctypes.windll.user32.keybd_event(0x1B, 0, 2, 0)
    wait(lambda: not menu_open())


accounts = []
tray._get_accounts = lambda: accounts.copy()
web.get_sync_state = lambda: "connected"
app = tray.BridgeTray()
original_update = app.update_state


def observe_update(*args, **kwargs):
    import traceback
    try:
        original_update(*args, **kwargs)
        print("Updated:", app._icon.title, flush=True)
    except Exception:
        traceback.print_exc()
        raise


app.update_state = observe_update
thread = app.run_detached()
wait(lambda: app._state == "disconnected" and app._icon.visible)
icon = app._icon
try:
    open_menu()
    first = icon._menu_handle
    accounts.append("sample@example.test")
    wait(lambda: app._state == "connected")
    time.sleep(2)
    print("Menu open during refresh:", menu_open(), "new menu ready:", icon._menu_handle is not first, flush=True)
    if menu_open():
        dismiss()
    wait(lambda: icon._menu_handle is not first and icon.title.endswith("Connected"))
    open_menu()
    dismiss()
    print("Refreshed menu reopened and dismissed", flush=True)
finally:
    if menu_open():
        dismiss()
    app._stopped.set()
    icon.stop()
    thread.join(10)
    assert not thread.is_alive()
