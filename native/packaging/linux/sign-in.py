#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Waits until the app shows its sign-in, which it does only once the core is open: sign-in.py <process>"""
import sys
import time

import gi
gi.require_version('Atspi', '2.0')
from gi.repository import Atspi, GLib  # noqa: E402


def names(node):
    if node is None:
        return
    # Otherwise it keeps looking the way it was first seen.
    node.clear_cache_single()
    yield node.get_name()
    for index in range(node.get_child_count()):
        yield from names(node.get_child_at_index(index))


seen = []
for _ in range(60):
    try:
        desktop = Atspi.get_desktop(0)
        apps = [desktop.get_child_at_index(index) for index in range(desktop.get_child_count())]
        seen = [name for app in apps if app and app.get_process_id() == int(sys.argv[1]) for name in names(app)]
    except GLib.Error:
        pass  # Something went away while it was looked at.
    if 'Test build. Use a test account.' in seen:
        sys.exit()
    time.sleep(0.5)
sys.exit(f'No sign-in, but {[name for name in seen if name]}')
