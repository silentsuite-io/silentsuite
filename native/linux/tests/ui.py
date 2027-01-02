# SPDX-License-Identifier: AGPL-3.0-only
"""Drives the app the way a screen reader and a keyboard do: it finds everything on the
accessibility bus and presses real keys, so what a test uses is named and reachable without a mouse.

    xvfb-run dbus-run-session -- /usr/bin/python3 ui.py <app> <folder for screenshots>

The app reads again only when the core's listener tells it to, so every check for a changed event,
calendar or session also covers the listener.
"""
import contextlib
import datetime
import json
import os
import pathlib
import re
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock
import urllib.parse

import gi

gi.require_version('Atspi', '2.0')
from gi.repository import Atspi, Gio, GLib  # noqa: E402

BINARY = os.path.abspath(sys.argv[1])
SCREENSHOTS = pathlib.Path(sys.argv[2])
SECOND_CLIENT = pathlib.Path(__file__).parents[2] / 'core/tests/second-client.mjs'
TEXT_ROLES = {Atspi.Role.TEXT, Atspi.Role.ENTRY, Atspi.Role.PASSWORD_TEXT}
BUTTON_ROLES = {Atspi.Role.PUSH_BUTTON, Atspi.Role.TOGGLE_BUTTON, Atspi.Role.LINK}


def key(*keys):
    subprocess.run(['xdotool', 'key', '--clearmodifiers', *keys], check=True)


def has(node, state):
    return node.get_state_set().contains(state)


def walk(node):
    """Everything on screen below the node."""
    if node is None:
        return  # An app without a window may not be there.
    for index in range(node.get_child_count()):
        child = node.get_child_at_index(index)
        if child is not None and has(child, Atspi.StateType.SHOWING):
            yield child
            yield from walk(child)


class Keyring:
    """The Secret Service of the test's desktop session, which a test can lock or take away."""
    NAME = 'org.freedesktop.secrets'

    def __init__(self):
        self.data = tempfile.mkdtemp()
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION)

    def start(self):
        """Unlocks it with a password, as signing in to the computer does. It goes with the message bus."""
        subprocess.run(['gnome-keyring-daemon', '--unlock', '--components=secrets'], input='made-up', text=True,
                       env={**os.environ, 'XDG_DATA_HOME': self.data}, check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def break_down(self):
        """Leaves something in its place that answers every call with an error."""
        subprocess.run(['pkill', '-f', '^gnome-keyring-daemon'], check=True)
        do_not_queue, is_owner = 4, 1
        for _ in range(100):
            if self.ask_the_bus('RequestName', GLib.Variant('(su)', (self.NAME, do_not_queue))) == is_owner:
                return
            time.sleep(0.1)
        raise TimeoutError('the keyring does not end')

    def mend(self):
        self.ask_the_bus('ReleaseName', GLib.Variant('(s)', (self.NAME,)))
        self.start()

    def lock(self):
        login = '/org/freedesktop/secrets/collection/login'
        self.bus.call_sync(self.NAME, '/org/freedesktop/secrets', 'org.freedesktop.Secret.Service', 'Lock',
                           GLib.Variant('(ao)', ([login],)), None, Gio.DBusCallFlags.NONE, -1)

    def forget_the_session(self):
        secrets = self.bus.call_sync(
            self.NAME, '/org/freedesktop/secrets', 'org.freedesktop.Secret.Service', 'SearchItems',
            GLib.Variant('(a{ss})', ({'kind': 'session'},)), None, Gio.DBusCallFlags.NONE, -1)
        for item in secrets.unpack()[0]:
            self.bus.call_sync(self.NAME, item, 'org.freedesktop.Secret.Item', 'Delete', None, None,
                               Gio.DBusCallFlags.NONE, -1)

    def ask_the_bus(self, method, arguments):
        return self.bus.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                                  method, arguments, None, Gio.DBusCallFlags.NONE, -1).unpack()[0]


class Notifications:
    """Takes the place of GNOME, which is not there: notes what the app wants to show or take away."""
    NAME = 'org.gtk.Notifications'
    INTERFACE = """<node><interface name="org.gtk.Notifications">
        <method name="AddNotification"><arg type="s"/><arg type="s"/><arg type="a{sv}"/></method>
        <method name="RemoveNotification"><arg type="s"/><arg type="s"/></method>
        </interface></node>"""

    def __init__(self):
        self.forget()

    def forget(self):
        self.shown = {}
        self.removed = set()

    def start(self):
        ready = threading.Event()
        threading.Thread(target=self.serve, args=[ready], daemon=True).start()
        if not ready.wait(10):
            raise TimeoutError('nobody takes the notifications')

    def serve(self, ready):
        context = GLib.MainContext()
        context.push_thread_default()
        flags = Gio.DBusConnectionFlags
        bus = Gio.DBusConnection.new_for_address_sync(
            Gio.dbus_address_get_for_bus_sync(Gio.BusType.SESSION),
            flags.AUTHENTICATION_CLIENT | flags.MESSAGE_BUS_CONNECTION, None, None)
        interface = Gio.DBusNodeInfo.new_for_xml(self.INTERFACE).interfaces[0]
        bus.register_object('/org/gtk/Notifications', interface, self.called, None, None)
        bus.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'RequestName',
                      GLib.Variant('(su)', (self.NAME, 0)), None, Gio.DBusCallFlags.NONE, -1)
        ready.set()
        GLib.MainLoop.new(context, False).run()

    def called(self, _bus, _sender, _path, _interface, method, arguments, call):
        _app, name, *content = arguments.unpack()
        if method == 'AddNotification':
            self.shown[name] = content[0]
        else:
            self.shown.pop(name, None)
            self.removed.add(name)
        call.return_value(None)


# The dialog of an event has the words of the web app. Those of the other editors are not there yet.
EVENT_WORDS = {
    'Title': 'Event title', 'Location': 'Event location', 'Save': 'Done', 'Delete': 'Delete event',
}


class AppTestCase(unittest.TestCase):
    def launch(self, *arguments, zone='Etc/UTC', is_installed=False, clock='24h', has_lists=False,
               **environment):
        home = tempfile.mkdtemp()
        self.home = pathlib.Path(home)
        self.app_id = 'io.silentsuite.SilentSuite.' + ('Demo' if '--demo' in arguments else 'Test')
        if is_installed:
            entry = self.home / 'applications' / f'{self.app_id}.desktop'
            entry.parent.mkdir()
            entry.write_text('[Desktop Entry]\nType=Application\nName=SilentSuite\nExec=silentsuite\n')
        self.settings = {'org/gnome/desktop/interface': {'clock-format': f"'{clock}'"}}
        self.write_settings()
        if is_installed:
            self.allow_notifications(True)
        settings = pathlib.Path(home, 'gtk-4.0/settings.ini')
        settings.parent.mkdir()
        settings.write_text('[Settings]\ngtk-enable-animations=false\n')
        # With the whole sidebar there is twice as much for `nodes` to go through.
        self.choices = self.home / self.app_id / 'window.ini'
        self.choices.parent.mkdir()
        self.choices.write_text(f'[Window]\nSidebarCollapsed={str(not has_lists).lower()}\n')
        self.environment = {
            **os.environ,
            'TZ': zone,
            'XDG_CONFIG_HOME': home,
            'XDG_DATA_HOME': home,
            'GSETTINGS_BACKEND': 'keyfile',
            'ADW_DISABLE_PORTAL': '1',
            # There is no graphics card on the runner.
            'GSK_RENDERER': 'cairo',
            'LIBGL_ALWAYS_SOFTWARE': '1',
            **environment,
        }
        self.arguments = arguments
        self.addCleanup(self.quit)
        self.start()

    def allow_notifications(self, are_allowed):
        """As the settings of GNOME do."""
        name = self.app_id.lower().replace('.', '-')
        self.settings[f'org/gnome/desktop/notifications/application/{name}'] = {'enable': str(are_allowed).lower()}
        self.write_settings()

    def write_settings(self):
        file = self.home / 'glib-2.0/settings/keyfile'
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(''.join(
            f'[{group}]\n' + ''.join(f'{name}={value}\n' for name, value in values.items())
            for group, values in self.settings.items()))

    def start(self):
        self.app = subprocess.Popen([BINARY, *self.arguments], env=self.environment)
        self.wait(self.root, 'the app on the accessibility bus', 30)

    def start_without_a_window(self, how='--background'):
        self.app = subprocess.Popen([BINARY, *self.arguments, how], env=self.environment)

        def is_running():
            return KEYRING.ask_the_bus('NameHasOwner', GLib.Variant('(s)', (self.app_id,)))
        self.wait(is_running, 'the app does not start', 30)

    def start_again(self):
        self.quit()
        self.start()

    def launch_demo(self, **options):
        self.launch('--demo', **options)
        self.see_month()
        self.wait(self.has_focus, 'the window gets no keys')

    def see_month(self):
        """The app starts with the week, which may have none of the events of a test."""
        self.see('Times in ', timeout=30)
        key('ctrl+1')
        self.see('Stand-up,')

    def quit(self):
        self.app.terminate()
        self.app.wait(10)

    def root(self):
        desktop = Atspi.get_desktop(0)
        for index in range(desktop.get_child_count()):
            app = desktop.get_child_at_index(index)
            if app is not None and app.get_process_id() == self.app.pid:
                # Otherwise what was drawn anew keeps looking the way it was first seen.
                app.set_cache_mask(Atspi.Cache.NONE)
                app.clear_cache()
                return app
        return None

    # Finding

    def wait(self, find, what, timeout=10):
        deadline = time.monotonic() + timeout
        while True:
            try:
                found = find()
            except GLib.Error:
                found = None  # It went away while it was looked at.
            if found:
                return found
            if time.monotonic() > deadline:
                self.screenshot(f'failed-{self._testMethodName}')
                self.fail(f'{what}\n{self.outline()}')
            time.sleep(0.1)

    def outline(self):
        """The names on screen. What was typed is not among them."""
        try:
            return '\n'.join(f'{node.get_role_name()}: {node.get_name()}' for node in walk(self.root()))
        except (GLib.Error, AttributeError, TypeError) as error:
            return f'no outline: {error}'

    def nodes(self, start, part=False):
        """Those whose name starts with, or has, the text."""
        def fits(name):
            return start in name if part else name.startswith(start)
        return [node for node in walk(self.root()) if fits(node.get_name() or '')]

    def controls(self, name):
        found = [node for node in self.nodes(name) if has(node, Atspi.StateType.FOCUSABLE)
                 and (node.get_name() == name or name.endswith(','))]
        return found or (self.controls(EVENT_WORDS[name]) if name in EVENT_WORDS else [])

    def field(self, name):
        fields = [node for node in self.controls(name) if node.get_role() in TEXT_ROLES]
        return fields[-1] if fields else None

    def see(self, start, timeout=10):
        return self.wait(lambda: self.nodes(start), f'“{start}” does not appear', timeout)[0]

    def see_text(self, text):
        self.wait(lambda: self.nodes(text, part=True), f'“{text}” does not appear')

    def see_no(self, start):
        self.wait(lambda: not self.nodes(start), f'“{start}” does not go away')

    def count(self, title):
        return len(self.controls(title + ','))

    # Doing

    def focus(self, find, what):
        """Goes with the Tab key to one of the controls that `find` returns."""
        def usable():
            return [node for node in find() if node and self.is_on(node)]
        nodes = self.wait(usable, f'{what} cannot be used')
        for _ in range(150):
            try:
                if any(has(node, Atspi.StateType.FOCUSED) for node in nodes):
                    return
                # A list that was drawn anew has other rows. The old ones have no state at all.
                if not all(has(node, Atspi.StateType.SENSITIVE) for node in nodes):
                    nodes = self.wait(usable, f'{what} cannot be used')
            except GLib.Error:
                nodes = self.wait(usable, f'{what} cannot be used')
            key('Tab')
            time.sleep(0.03)
        self.wait(lambda: False, f'{what} cannot be reached with the keyboard', 0)

    @staticmethod
    def is_on(node):
        """GTK says it only of the control that was turned off, not of those inside."""
        while node is not None and node.get_role() != Atspi.Role.APPLICATION:
            if not has(node, Atspi.StateType.SENSITIVE):
                return False
            node = node.get_parent()
        return True

    def press(self, name, *, with_key='space'):
        """Presses a control of that name, or an event if the name ends with a comma. The focus
        stays in a dialog that is open, so a control behind it is not reached."""
        self.focus(lambda: self.controls(name), f'“{name}”')
        key(with_key)

    def choose(self, field, index):
        """From a drop-down. A key can get lost while it opens, so the row says when it is reached. `index`
        is counted from the end, because the value it has now can be a row as well, before the others."""
        def rows():
            boxes = [node for node in self.nodes(field) if node.get_role() == Atspi.Role.COMBO_BOX]
            return [node for box in boxes for node in walk(box) if node.get_role() == Atspi.Role.LIST_ITEM]
        self.press(field)
        self.wait(lambda: len(rows()) > 3, f'“{field}” does not open')
        for _ in range(12):
            if has(rows()[index], Atspi.StateType.FOCUSED):
                break
            key('Down')
            time.sleep(0.2)
        key('Return')
        time.sleep(0.5)

    def type(self, text, name):
        self.focus(lambda: [self.field(name)], f'the field “{name}”')
        key('ctrl+a', 'Delete')
        if text:
            subprocess.run(['xdotool', 'type', '--delay', '15', text], check=True)
        if name != 'Password':
            self.wait(lambda: self.value(name) == text, f'“{name}” does not take the text')

    def value(self, name):
        field = self.field(name)
        return Atspi.Text.get_text(field, 0, Atspi.Text.get_character_count(field))

    def open(self, title):
        self.press(f'{title},')
        self.wait(lambda: self.field('Title'), 'the editor does not open')

    def create(self, title):
        key('ctrl+n')
        self.wait(lambda: self.field('Title'), 'the editor does not open')
        self.type(title, 'Title')

    def save_without_answer(self):
        """The editor closes, and the bar has the change."""
        self.press('Save')
        self.editor_closes()
        self.see_text('Not confirmed by the server')

    def change_account(self, name, remember=True, shows='Stand-up,'):
        self.sign_out()
        self.wait(lambda: self.field('Email or Username'), 'not signed out')
        self.type(name, 'Email or Username')
        self.type('made-up', 'Password')
        if not remember:
            self.press('Keep Me Signed In')
        self.press('Sign In')
        self.see(shows)

    def editor_closes(self):
        self.wait(lambda: self.field('Title') is None, 'the editor does not close')

    def open_task(self, title):
        self.press(f'{title},', with_key='Return')
        self.wait(lambda: self.field('Title') and self.value('Title') == title, 'the task is not read')

    def contact_closes(self):
        self.wait(lambda: self.field('Given Name') is None, 'the editor does not close')

    def select(self, name, detail):
        """`detail` is something that only the card says. The arrow keys go through the list, and
        the Tab key goes on to the card."""
        def rows():
            return self.controls(name) + self.controls(f'{name},')

        def is_in_list(node):
            return has(node, Atspi.StateType.FOCUSABLE) and node.get_parent().get_name() == 'Contacts'
        self.focus(lambda: [node for node in walk(self.root()) if is_in_list(node)], 'the list')
        key('Home')
        for _ in range(12):
            if any(has(row, Atspi.StateType.FOCUSED) for row in rows()):
                break
            key('Down')
            time.sleep(0.1)
        self.wait(lambda: any(has(row, Atspi.StateType.FOCUSED) for row in rows()), f'{name} is not selected', 0)
        if detail:
            self.see(detail)

    def edit_contact(self, name, detail, given):
        self.select(name, detail)
        self.press('Edit')
        self.wait(lambda: self.field('Given Name') and self.value('Given Name') == given,
                  'the contact is not read')

    def place(self, node):
        """Where it is in the window."""
        return Atspi.Component.get_extents(node, Atspi.CoordType.WINDOW)

    def is_below(self, node, other):
        above = self.place(other)
        return self.place(node).y >= above.y + above.height

    def sign_out(self):
        self.press('User menu')
        self.wait(lambda: self.controls('Log out'), 'the menu does not open')
        self.press('Log out')

    def choose_from_menu(self, index):
        """GTK 4.14 has no names for the items of a menu."""
        def items():
            return [node for node in walk(self.root()) if node.get_role() == Atspi.Role.MENU_ITEM]
        key('F10')
        self.focus(lambda: items() and [items()[index]], 'the main menu')
        key('Return')

    # Reminders

    def is_opened(self, title):
        self.wait(lambda: self.field('Title') and self.value('Title') == title, f'“{title}” is not opened')

    def open_preferences(self):
        key('ctrl+comma')
        self.see('Show Titles')

    def is_checked(self, switch):
        return has(self.controls(switch)[0], Atspi.StateType.CHECKED)

    def set_switch(self, name, is_on):
        self.press(name)
        self.wait(lambda: self.is_checked(name) == is_on, f'“{name}” does not change')

    def keep_an_offline_copy(self):
        name = 'Keep an offline copy on this device'
        key('ctrl+comma')
        self.wait(lambda: self.controls(name), 'no switch for the offline copy')
        self.assertFalse(self.is_checked(name))
        self.set_switch(name, True)
        key('Escape')
        self.see_no(name)
        # It is read again, so this says that it was stored.
        key('ctrl+comma')
        self.wait(lambda: self.controls(name) and self.is_checked(name), 'the offline copy is not kept')
        self.screenshot('offline-copy')
        key('Escape')
        self.see_no(name)

    def turn_reminders_on(self):
        self.open_preferences()
        self.set_switch('Reminders', True)
        key('Escape')
        self.see_no('Show Titles')

    def act(self, action, *target):
        """Asks the app for one of its actions the way the desktop does."""
        target = [GLib.Variant('s', text) for text in target]
        KEYRING.bus.call_sync(
            self.app_id, '/' + self.app_id.replace('.', '/'), 'org.freedesktop.Application', 'ActivateAction',
            GLib.Variant('(sava{sv})', (action, target, {})), None, Gio.DBusCallFlags.NONE, -1)

    def click(self, notification):
        self.act(notification['default-action'].removeprefix('app.'), notification['default-action-target'])

    @staticmethod
    def has_window():
        found = subprocess.run(['xdotool', 'search', '--onlyvisible', '--name', '^SilentSuite Test$'],
                               stdout=subprocess.PIPE, check=False)
        return bool(found.stdout)

    @staticmethod
    def has_focus():
        found = subprocess.run(['xdotool', 'getwindowfocus', 'getwindowname'], text=True,
                               stdout=subprocess.PIPE, check=False)
        return found.stdout.strip() == 'SilentSuite Test'

    def window_goes(self):
        self.wait(lambda: not self.has_window(), 'the window does not go away')

    def screenshot(self, name):
        time.sleep(0.5)
        subprocess.run(['import', '-window', 'root', SCREENSHOTS / f'{name}.png'], check=True)


class DemoTests(AppTestCase):
    """On the core's made-up account."""

    def test_month(self):
        self.launch_demo(has_lists=True)
        for name in ['Personal', 'Work', 'Familie', 'Team holidays']:
            self.assertTrue(self.controls(f'Hide {name}'), name)
        self.see('Lisbon,')
        self.screenshot('month-light')

        self.press('Hide Personal')
        self.see_no('Zahnarzt Müller,')
        self.press('Show Personal')
        self.see('Zahnarzt Müller,')

        today = datetime.datetime.now(datetime.timezone.utc).date()
        next_month = today.replace(day=1) + datetime.timedelta(days=32)
        key('alt+Right')
        self.see(f'{next_month:%B %Y}')
        key('ctrl+t')
        self.see(f'{today:%B %Y}')

    def test_sidebar_and_theme(self):
        self.launch_demo(has_lists=True, is_installed=True)
        self.press('Tasks')
        self.see('Hide Shared')
        today = datetime.datetime.now(datetime.timezone.utc).date()
        self.press(f'{today:%A, %B} {today.day}, {today.year}')
        self.see('Hide Familie')
        self.press('Settings')
        self.see('Connected server')
        self.press('Security')
        self.see('Not available yet')
        self.press('Account')
        self.press('Reminders and offline copy')
        self.see('Start at Login')
        key('Escape')
        self.see_no('Start at Login')
        key('alt+1')
        self.press('Add calendar')
        self.see('Not available yet')
        self.press('OK')
        self.see_no('Not available yet')

        self.press('Open Personal actions')
        self.see('Rename')
        key('Escape')
        self.see_no('Rename')
        self.press('Toggle theme')
        self.see('Light')
        key('Down')
        key('Return')
        self.see_no('Light')
        key('F9')
        self.see('Expand sidebar')
        self.see_no('Hide Personal')
        self.assertEqual(set(self.choices.read_text().split()), {'[Window]', 'Theme=dark', 'SidebarCollapsed=true'})
        self.start_again()
        self.see('Expand sidebar')

    def test_dark(self):
        self.launch_demo(ADW_DEBUG_COLOR_SCHEME='prefer-dark')
        self.screenshot('month-dark')
        key('ctrl+2')
        self.see('Week ')
        self.screenshot('week-dark')

    def test_week(self):
        self.launch_demo()
        key('ctrl+2')
        self.see('Week ')
        self.screenshot('week-light')
        # Every day and every event can be reached and says what it is.
        today = datetime.datetime.now(datetime.timezone.utc).date()
        monday = today - datetime.timedelta(days=today.weekday())
        for day in (monday + datetime.timedelta(days=offset) for offset in range(1, 6)):
            self.see(f'{day:%A} {day.day} {day:%B} {day.year}')
        key('alt+Right')
        self.wait(lambda: self.count('Stand-up') == 3, 'no other week')
        self.press('Stand-up,', with_key='Return')
        self.wait(lambda: self.field('Title'), 'the editor does not open')
        self.assertEqual(self.value('Title'), 'Stand-up')
        key('Escape')
        self.editor_closes()

    def test_many_on_a_day(self):
        """The month has room for four. In the week those at the same time stand side by side."""
        self.launch('--demo', zone='Europe/Berlin', SILENTSUITE_DEMO_NOW='2026-12-24T10:05')
        self.see_month()
        self.wait(self.has_focus, 'the window gets no keys')
        titles = ['One', 'Two', 'Three', 'Four', 'Five']
        for title in titles:
            self.create(title)
            self.press('Save')
            self.editor_closes()
        # There is one more on each Thursday.
        name = self.see('2 more events, Thursday 24 December').get_name()
        self.screenshot('month-more')
        self.press(name)
        self.see('Week ')
        places = [self.place(self.see(f'{title}, 10:00')) for title in titles]
        self.assertEqual(len({place.x for place in places}), 5)
        self.assertEqual(len({place.y for place in places}), 1)
        self.screenshot('week-side-by-side')

    def test_search(self):
        """It goes through the events of a year before and after, and says a series once."""
        self.launch_demo()
        key('ctrl+f')
        subprocess.run(['xdotool', 'type', 'muller'], check=True)
        self.wait(lambda: self.nodes('Zahnarzt Müller, Personal'), 'nothing is found')
        self.type('stand-up', 'Search events')
        self.wait(lambda: len(self.nodes('Stand-up, Work ·')) == 1, 'the series is not found once')
        self.press('Stand-up,')
        self.is_opened('Stand-up')
        key('Escape')
        self.editor_closes()
        self.type('nothing like it', 'Search events')
        self.see('No results')
        key('Escape')
        self.see_no('No results')
        self.assertEqual(self.value('Search events'), '')

    def drag(self, start, end, during=None):
        """From one place of the window to another, slowly enough to be seen."""
        place = subprocess.run(['xdotool', 'getactivewindow', 'getwindowgeometry', '--shell'],
                               check=True, stdout=subprocess.PIPE, text=True).stdout
        left, top, width, height = (
            int(re.search(rf'^{name}=(-?\d+)$', place, re.M)[1]) for name in ['X', 'Y', 'WIDTH', 'HEIGHT'])
        # The shadow is around what the app says the places in.
        frame = self.place(next(node for node in walk(self.root()) if node.get_role() == Atspi.Role.FRAME))
        corner = left + (width - frame.width) // 2, top + (height - frame.height) // 2

        def move(place):
            subprocess.run(['xdotool', 'mousemove', *(str(int(a + b)) for a, b in zip(corner, place))], check=True)
            time.sleep(0.1)
        move(start)
        subprocess.run(['xdotool', 'mousedown', '1'], check=True)
        time.sleep(0.1)
        for step in range(1, 6):
            move(old + (new - old) * step / 5 for old, new in zip(start, end))
        if during:
            during()
        subprocess.run(['xdotool', 'mouseup', '1'], check=True)

    def test_draw_in_the_week(self):
        """Clicks and drags in the hours, at a fixed time: Thursday, 24 December 2026, 10:05."""
        self.launch('--demo', zone='Europe/Berlin', SILENTSUITE_DEMO_NOW='2026-12-24T10:05')
        self.see('Planning,', timeout=30)
        self.wait(self.has_focus, 'the window gets no keys')
        box = self.place(self.controls('Planning,')[0])
        day, hour = self.place(self.see('Tuesday 22 December')).width, box.height / 1.5
        x, top = box.x + box.width / 2, box.y

        noon = top - 2 * hour
        # A click on empty time makes an event of an hour there.
        self.drag((x + day, noon + 4), (x + day, noon + 4))
        self.wait(lambda: self.field('Title'), 'a click opens no editor')
        self.assertEqual(self.value('Start date'), '2026-12-23')
        self.assertEqual((self.value('Start time'), self.value('End time')), ('12:00', '13:00'))
        key('Escape')
        self.editor_closes()

        # A drag makes one as long as it is.
        self.drag((x + day, noon + 4), (x + day, noon + 2 * hour - 4), lambda: self.screenshot('week-create'))
        self.wait(lambda: self.field('Title'), 'a drag opens no editor')
        self.assertEqual((self.value('Start time'), self.value('End time')), ('12:00', '14:00'))
        self.type('Picnic', 'Title')
        self.press('Save')
        self.editor_closes()
        self.see('Picnic, 12:00')
        self.assertEqual(self.place(self.controls('Planning,')[0]).y, top)

        # Longer, and to another day.
        # GTK rounds places down for each widget around, so its last pixels are a little further down.
        self.drag((x + day, noon + 2 * hour + 1), (x + day, noon + 3 * hour + 1),
                  lambda: self.screenshot('week-longer'))
        self.see('Event moved')
        self.wait(lambda: self.height('Picnic') > 2.8 * hour, 'the event does not get longer')
        self.screenshot('week-longer-saved')
        self.drag((x + day, noon + hour), (x + 2 * day, noon + 2 * hour), lambda: self.screenshot('week-move'))
        self.wait(lambda: 'Thursday 24' in self.see('Picnic,').get_name(), 'the event does not move')
        self.screenshot('week-moved')
        self.assertTrue(self.controls('Dismiss'))
        self.press('Undo')
        self.wait(lambda: 'Wednesday 23' in self.see('Picnic,').get_name(), 'the event does not go back')

        # For a series there is a question. Without an answer nothing is changed.
        # The focus can have moved the hours.
        top = self.place(self.controls('Planning,')[0]).y
        self.drag((x, top + hour), (x + 2 * day, top + hour))
        self.wait(lambda: self.controls('This event'), 'no question')
        self.assertFalse(self.is_on(self.controls('This and all future events')[0]))
        self.press('Cancel')
        self.see_no('Edit recurring event')
        self.assertIn('Tuesday 22', self.see('Planning,').get_name())
        self.drag((x, top + hour), (x + 2 * day, top + hour))
        self.press('This event')
        self.wait(lambda: 'Thursday 24' in self.see('Planning,').get_name(), 'the event does not move')

    def height(self, title):
        return self.place(self.controls(f'{title},')[0]).height

    def test_wrong_date(self):
        """It stays as it was typed, and nothing is saved until it is right."""
        self.launch_demo()
        self.create('Picnic')
        self.type('2026-13', 'Start date')
        self.see('Use 2026-06-09 format')
        self.assertFalse(self.is_on(self.controls('Done')[0]))
        key('Escape')
        self.see('Discard changes?')
        self.press('Cancel')
        self.see_no('Discard changes?')
        self.assertEqual(self.value('Start date'), '2026-13')
        self.type('2026-12-30', 'Start date')
        self.see_no('Use 2026-06-09 format')
        self.assertEqual(self.value('End date'), '2026-12-30')
        # A time that cannot be read goes back to the last good one.
        self.type('noon', 'Start time')
        key('Tab')
        self.wait(lambda: self.value('Start time') != 'noon', 'the wrong time stays')
        self.press('Save')
        self.editor_closes()

    def test_other_time_zone(self):
        """An hour ahead of the made-up events' zone all year."""
        self.launch_demo(zone='Europe/Helsinki')
        self.see('Planning, 15:00')
        self.open('Planning')
        self.see('Event anchored in ')
        self.assertEqual(self.value('Start time'), '14:00')  # In the event's own zone.
        self.screenshot('editor-other-zone')
        # Saving another field must not move the event.
        self.type('Workshop', 'Title')
        self.press('Save')
        self.press('All events')
        self.see('Workshop, 15:00')

    def test_create_and_delete(self):
        self.launch_demo()
        self.create('Picnic')
        self.screenshot('editor-new')
        self.press('Save')
        self.see('Picnic,')
        self.editor_closes()

        self.open('Picnic')
        self.press('Delete')
        self.see('Delete event?')
        self.press('Delete event')
        self.see_no('Picnic,')

    def test_repeating_event(self):
        self.launch_demo()
        count = self.count('Stand-up')
        self.open('Stand-up')
        self.screenshot('editor-repeating')
        self.type('Moved', 'Title')
        key('Return')
        self.wait(lambda: self.controls('This event'), 'no question')
        self.screenshot('this-or-all')
        self.press('This event')
        self.see('Moved,')
        self.assertEqual(self.count('Stand-up'), count - 1)
        self.editor_closes()

        self.open('Stand-up')
        self.type('Daily', 'Title')
        self.press('Save')
        self.press('All events')
        self.see_no('Stand-up,')
        self.assertEqual(self.count('Daily'), count - 1)
        self.editor_closes()

        self.open('Daily')
        self.press('Delete')
        self.press('All events')
        self.see_no('Daily,')

    def test_failed_saves_keep_the_fields(self):
        """The made-up account answers with the result an event is named after."""
        self.launch_demo()
        self.create('refused')
        self.press('Save')
        self.see_text('server refused')
        self.assertEqual(self.value('Title'), 'refused')

        self.type('conflict', 'Title')
        self.press('Save')
        self.see_text('changed elsewhere')
        self.assertEqual(self.value('Title'), 'conflict')
        self.screenshot('save-conflict')

        # The core has the change now, so the editor is not needed any more.
        self.type('unconfirmed', 'Title')
        self.save_without_answer()
        self.assertIn('Not synced yet', self.see('unconfirmed,').get_name())
        self.screenshot('waiting')
        self.press('Check Again')
        self.see_no('Not confirmed by the server')
        self.assertEqual(self.count('unconfirmed'), 1)
        self.assertNotIn('Not synced yet', self.see('unconfirmed,').get_name())

    def test_unsaved_change_is_kept(self):
        """The core keeps a change without an answer until the user says what to do with it."""
        self.launch_demo()
        self.create('unconfirmed conflict')
        self.save_without_answer()
        self.press('Check Again')
        self.see('“unconfirmed conflict” was not saved')
        self.screenshot('not-saved')
        self.press('Cancel')
        self.see_no('“unconfirmed conflict” was not saved')
        self.press('Check Again')
        self.press('Discard')
        self.see_no('Not confirmed by the server')
        self.assertFalse(self.nodes('unconfirmed conflict,'))

    def fail_to_save(self, title, scope=None):
        """Changes an event, which somebody else has changed meanwhile, and leaves it unsaved."""
        self.open(title)
        self.type('unconfirmed conflict', 'Title')
        self.press('Save')
        if scope:
            self.press(scope)
        self.editor_closes()
        self.press('Check Again')
        self.see('“unconfirmed conflict” was not saved')
        # The other version comes two seconds after the conflict, and changes nothing the month shows.
        time.sleep(3)
        self.press('Cancel')
        self.see_no('“unconfirmed conflict” was not saved')

    def edit_again(self):
        self.press('Check Again')
        self.press('Edit')
        self.wait(lambda: self.field('Title') and self.value('Title') == 'unconfirmed conflict',
                  'the editor does not have what was typed')
        self.see_text('changed elsewhere')

    def test_unsaved_change_is_edited_again(self):
        self.launch_demo()
        self.fail_to_save('Zahnarzt Müller')
        self.edit_again()
        self.screenshot('edit-again')
        # The banner has two lines and does not lie over the first field.
        self.assertTrue(self.is_below(self.field('Title'), self.controls('Discard and Reload')[0]))
        self.type('Rescued', 'Title')
        self.press('Save')
        self.editor_closes()
        self.see('Rescued,')
        # It is the same event, not a second one.
        self.see_no('Zahnarzt Müller,')
        self.see_no('Not confirmed by the server')

    def test_unsaved_change_of_an_event_that_is_gone(self):
        self.launch_demo()
        self.fail_to_save('Stand-up', 'This event')
        self.open('Stand-up')
        self.press('Delete')
        self.press('All events')
        self.see_no('Stand-up,')
        self.editor_closes()

        self.edit_again()
        self.assertFalse(self.controls('Discard and Reload'))
        self.type('Rescued', 'Title')
        self.press('Save')
        self.editor_closes()
        self.see('Rescued,')
        # One occurrence was changed, so it does not become a series.
        self.assertEqual(self.count('Rescued'), 1)
        self.see_no('Not confirmed by the server')

    def test_conflict_shows_the_current_event(self):
        """Somebody else changes the event a moment after the conflict, as a sync brings it."""
        self.launch_demo()
        self.open('Zahnarzt Müller')
        self.type('conflict', 'Title')
        self.press('Save')
        self.see_text('changed elsewhere')
        self.press('Discard and Reload')
        self.wait(lambda: self.value('Title') == 'Zahnarzt Müller', 'the event is not read again', 15)
        self.assertEqual(self.value('Location'), 'Changed elsewhere')
        self.see_no('This was changed elsewhere')

        # The next change is made to that version.
        self.type('Rescued', 'Title')
        self.press('Save')
        self.editor_closes()
        self.see('Rescued,')

    def test_change_found_by_a_sync(self):
        """It was saved after all."""
        self.launch_demo()
        self.create('unconfirmed found')
        self.save_without_answer()
        self.see_no('Not confirmed by the server')
        self.assertEqual(self.count('unconfirmed found'), 1)

    def test_late_answer_opens_nothing_over_the_editor(self):
        self.launch_demo()
        self.create('unconfirmed conflict late')
        self.save_without_answer()
        self.press('Check Again')
        self.create('Picnic')
        # The answer takes four seconds.
        time.sleep(6)
        self.assertFalse(self.nodes('“unconfirmed conflict late” was not saved'))
        self.assertEqual(self.value('Title'), 'Picnic')
        self.press('Save')
        self.editor_closes()
        self.see('Picnic,')
        # The change is still there.
        self.press('Check Again')
        self.see('“unconfirmed conflict late” was not saved')

    def test_offline(self):
        self.launch_demo()
        self.change_account('offline')
        self.create('Picnic')
        self.save_without_answer()
        self.assertIn('Not synced yet', self.see('Picnic,').get_name())
        self.screenshot('offline')
        # This one brings the connection.
        self.create('online')
        self.press('Save')
        self.see_no('Not confirmed by the server')
        self.assertNotIn('Not synced yet', self.see('Picnic,').get_name())

    def test_locked(self):
        """The account was not checked for a week."""
        self.launch_demo()
        self.change_account('locked', shows='No Connection')
        self.assertFalse(self.nodes('Not confirmed by the server'))
        self.screenshot('locked')
        self.press('Try Again')
        self.see('Stand-up,')
        self.assertFalse(self.nodes('No Connection'))

    def test_kept_changes(self):
        """An account with a change of each kind that was not saved, and one that cannot be read."""
        unreadable = 'Changes on this device could not be read'
        self.launch_demo()
        self.change_account('kept')
        self.press('Check Again')
        # Cancel goes on to the next one, and this is the last.
        for _ in range(10):
            self.wait(lambda: self.controls('Discard'), 'no question')
            if self.nodes(unreadable):
                break
            key('Escape')
            time.sleep(1)
        self.see(unreadable)
        self.screenshot('unreadable')
        self.press('Discard')
        self.see_no(unreadable)
        self.see_text('Not confirmed by the server')

    def test_date_that_was_reset(self):
        """The user and somebody else both moved the event. The editor has the other one's date."""
        self.launch_demo()
        self.change_account('kept')
        self.press('Check Again')
        self.see('“Stand-up with Zoë” was not saved')
        key('Escape')
        self.see('“Planning and review” was not saved')
        self.press('Edit')
        self.wait(lambda: self.field('Title') and self.value('Title') == 'Planning and review',
                  'the editor does not have what was typed')
        self.see('Date and repeat were reset.')
        self.screenshot('date-reset')
        self.press('Save')
        self.press('All events')
        self.editor_closes()
        self.see('Planning and review,')
        self.see_no('Planning, ')

    def test_quitting_asks_first(self):
        question = 'Quit and delete changes?'
        self.launch_demo()
        # Nothing is stored for this one.
        self.change_account('somebody', remember=False)
        self.create('Picnic')
        # Closing the window would close the editor first.
        for keys in ['ctrl+q', 'ctrl+w']:
            key(keys)
            self.see(question)
            self.press('Cancel')
            self.see_no(question)
            self.assertEqual(self.value('Title'), 'Picnic')
        self.type('unconfirmed', 'Title')
        self.save_without_answer()

        key('ctrl+w')
        self.see(question)
        self.see('Changes the server has not confirmed: 1')
        self.screenshot('quit-warning')
        self.press('Cancel')
        self.see_no(question)
        key('ctrl+q')
        self.press('Quit')
        self.assertEqual(self.app.wait(10), 0)

        # With nothing to lose there is no question.
        for keys in ['ctrl+q', 'ctrl+w']:
            self.start()
            self.see_month()
            self.create('Picnic')
            key('Escape')
            self.press('Discard')
            self.editor_closes()
            key(keys)
            self.assertEqual(self.app.wait(10), 0)

        # Neither is there one for a change that is stored on this device.
        self.start()
        self.see_month()
        self.create('unconfirmed')
        self.save_without_answer()
        key('ctrl+q')
        self.assertEqual(self.app.wait(10), 0)

    def end_session(self):
        """The save finds out that the session has ended."""
        self.open('Zahnarzt Müller')
        self.type('ended', 'Title')
        self.press('Save')
        self.see('Your session has ended')
        self.press('Sign In')
        self.wait(lambda: self.field('Password'), 'no sign-in')

    def test_sign_in_from_the_editor(self):
        self.launch_demo()
        self.end_session()
        self.type('made-up', 'Password')
        key('Return')
        self.wait(lambda: self.field('Password') is None, 'not signed in')
        self.see_no('Your session has ended')
        self.assertEqual(self.value('Title'), 'ended')
        self.type('Rescued', 'Title')
        self.press('Save')
        self.editor_closes()
        self.see('Rescued,')

    def test_other_account_while_changes_wait(self):
        self.launch_demo()
        self.create('unconfirmed')
        self.save_without_answer()
        self.end_session()
        self.type('somebody else', 'Email or Username')
        self.type('made-up', 'Password')
        key('Return')
        self.see_text('Sign out first')

    def test_calendar_of_an_event(self):
        """Only a new event can choose. The core cannot move one yet."""
        def can_choose(calendar):
            return self.is_on(self.controls(calendar)[0])
        self.launch_demo()
        self.create('Picnic')
        self.assertTrue(can_choose('Work'))
        self.assertFalse(self.controls('Team holidays'))
        self.press('Work')
        self.press('Save')
        self.editor_closes()
        self.assertIn('Work', self.see('Picnic,').get_name())
        self.open('Zahnarzt Müller')
        self.is_opened('Zahnarzt Müller')
        self.assertFalse(can_choose('Work'))

    def test_settings(self):
        self.launch_demo()
        self.press('Settings')
        self.see('demo@example.com')
        self.press('Language and time')
        self.assertTrue(has(self.controls('24-hour')[0], Atspi.StateType.PRESSED))
        self.press('12-hour')
        self.press('Sync account preferences')
        self.see('Preferences synced.')
        self.screenshot('settings-region')
        # The sidebar has one too, before it.
        self.focus(lambda: self.controls('Calendar')[-1:], 'the settings of the calendar')
        key('space')
        self.press('Sunday')
        self.choose('Default reminder for new events,', -2)
        self.screenshot('settings-calendar')

        key('alt+1')
        self.press('New event')
        self.see('Reminder 1, 1 hour before')
        self.assertRegex(self.value('Start time'), r'^[0-9]+:[0-9]{2} [AP]M$')
        key('Escape')
        self.editor_closes()
        self.screenshot('settings-week')
        self.press('Settings')
        self.assertTrue(has(self.controls('Sunday')[0], Atspi.StateType.PRESSED))

    def test_labels_and_reminders(self):
        self.launch_demo()
        self.create('Concert')
        # The account's default.
        self.see('Reminder 1, 15 minutes before')
        self.press('Remove reminder 1')
        self.see('No reminders')
        self.type('Music', 'Event labels')
        key('Return')
        self.see('Remove label: Music')
        self.press('Add reminder')
        self.choose('Reminder 1,', -1)
        custom = 'Custom reminder 1 minutes before'
        self.wait(lambda: self.field(custom), 'no field for the minutes')
        self.type('1.5', custom)
        self.see('Enter whole minutes')
        self.assertFalse(self.is_on(self.controls('Done')[0]))
        self.type('45', custom)
        self.see_no('Enter whole minutes')
        self.screenshot('event-labels-reminders')
        self.press('Save')
        self.editor_closes()

        self.open('Concert')
        self.see('Remove label: Music')
        self.assertEqual(self.value(custom), '45')
        self.press('All day')
        self.see('Reminder 1, On the day')
        self.assertEqual(self.value('Reminder 1 time'), '09:00')
        self.screenshot('event-reminder-all-day')
        self.press('All day')
        self.wait(lambda: self.field(custom) and self.value(custom) == '45', 'the minutes do not come back')
        self.press('Remove reminder 1')
        self.see('No reminders')
        self.press('Remove label: Music')
        self.see_no('Remove label: Music')
        self.press('Save')
        self.editor_closes()
        self.open('Concert')
        self.see('No reminders')
        self.assertFalse(self.nodes('Remove label'))

    def test_read_only_calendar(self):
        self.launch_demo()
        self.open('Office closed')
        self.wait(lambda: self.value('Title') == 'Office closed', 'the event is not read')
        self.assertFalse(self.is_on(self.field('Title')))
        self.assertFalse(self.is_on(self.controls('Done')[0]))
        self.assertFalse(self.controls('Delete event'))
        self.screenshot('editor-read-only')
        key('Escape')
        self.editor_closes()

    def test_sign_out_and_in(self):
        self.launch_demo()
        self.create('unconfirmed')
        self.save_without_answer()

        self.sign_out()
        self.see('Sign out and delete changes?')
        self.screenshot('sign-out-warning')
        self.press('Sign Out')
        self.wait(lambda: self.field('Email or Username'), 'not signed out')
        self.assertFalse(self.nodes('Stand-up,'))
        self.screenshot('sign-in')

        self.press('Own Server')
        self.type('http://example.com', 'Address (https://)')
        self.type('two-factor', 'Email or Username')
        self.type('wrong', 'Password')
        self.press('Sign In')
        self.see_text('starts with https://')
        self.type('https://example.com', 'Address (https://)')
        self.press('Sign In')
        self.see_text('Wrong email')
        self.screenshot('sign-in-problem')
        self.type('made-up', 'Password')
        key('Return')

        self.wait(lambda: self.field('Code'), 'no question for the code')
        self.screenshot('two-factor')
        self.type('000000', 'Code')
        self.press('Sign In')
        self.see_text('Wrong code')
        self.type('123456', 'Code')
        key('Return')
        self.see('Stand-up,')
        self.assertFalse(self.nodes('unconfirmed,'))

        # Without waiting changes there is nothing to ask.
        self.sign_out()
        self.wait(lambda: self.field('Email or Username'), 'not signed out')
        self.assertEqual(self.value('Email or Username'), '')

    def test_hosted_accounts(self):
        """The made-up hosted service knows accounts by what is wrong with them."""
        self.launch_demo()
        self.sign_out()
        self.wait(lambda: self.field('Email or Username'), 'not signed out')
        self.type('no-access', 'Email or Username')
        self.type('made-up', 'Password')
        key('Return')
        self.see_text('no access to the app')

        for name, text in [('read-only', 'This account is read-only'), ('unconfirmed', 'not confirmed yet')]:
            self.type(name, 'Email or Username')
            self.type('made-up', 'Password')
            key('Return')
            self.see('Stand-up,')
            self.see_text(text)
            # Neither the button nor its key.
            self.assertFalse([node for node in self.nodes('New event') if has(node, Atspi.StateType.SHOWING)])
            key('ctrl+n')
            time.sleep(0.5)
            self.assertIsNone(self.field('Title'))
            self.screenshot(f'account-{name}')
            self.sign_out()
            self.wait(lambda: self.field('Email or Username'), 'not signed out')


class Line:
    """Between the app and the server. While it is cut, nothing gets through, and nobody is told."""

    def __init__(self):
        self.is_cut = False
        # Everything waits then, and arrives later.
        self.is_held = False
        self.refused = 0
        self.listener = socket.create_server(('127.0.0.1', 0))
        self.address = f'http://127.0.0.1:{self.listener.getsockname()[1]}'
        threading.Thread(target=self.listen, daemon=True).start()

    def listen(self):
        while True:
            try:
                near, _ = self.listener.accept()
            except OSError:
                return  # It is closed.
            threading.Thread(target=self.connect, args=[near], daemon=True).start()

    def connect(self, near):
        with near, contextlib.suppress(OSError):
            request = b''
            while b'\r\n\r\n' not in request:
                part = near.recv(4096)
                if not part:
                    return
                request += part
            if self.is_cut:
                self.refused += 1
                return
            host, port = request.split()[1].decode().rsplit(':', 1)
            with socket.create_connection((host, int(port))) as far:
                near.sendall(b'HTTP/1.1 200 OK\r\n\r\n')
                back = threading.Thread(target=self.carry, args=[far, near], daemon=True)
                back.start()
                self.carry(near, far)
                back.join()

    def carry(self, source, target):
        with contextlib.suppress(OSError):
            while part := source.recv(65536):
                while self.is_held:
                    time.sleep(0.05)
                if not self.is_cut:
                    target.sendall(part)
        with contextlib.suppress(OSError):
            target.shutdown(socket.SHUT_WR)

    def close(self):
        self.listener.close()


class NoteTests(AppTestCase):
    """The notes of the core's made-up account."""

    def launch_notes(self, **options):
        self.launch_demo(**options)
        key('alt+4')
        self.see('Lisbon in December,')

    def open_note(self, title):
        self.press(f'{title},', with_key='Return')
        self.wait(lambda: self.field('Note title') and self.value('Note title') == title, 'the note is not read')

    def test_list_and_search(self):
        self.launch_notes(has_lists=True)
        self.see('Select a note to edit')
        self.screenshot('notes-list')
        self.open_note('Lisbon in December')
        self.screenshot('notes-open')
        self.press('Hide Work')
        self.see_no('Planning,')
        self.press('Show Work')
        self.see('Planning,')
        key('ctrl+f')
        subprocess.run(['xdotool', 'type', 'muskat'], check=True)
        self.see_no('Planning,')
        self.see('Grießnockerl,')
        # The open one stays open.
        self.assertEqual(self.value('Note title'), 'Lisbon in December')

    def test_dark(self):
        self.launch_notes(ADW_DEBUG_COLOR_SCHEME='prefer-dark')
        self.open_note('Planning')
        self.screenshot('notes-dark')

    def test_create_change_and_delete(self):
        self.launch_notes()
        key('ctrl+n')
        self.wait(lambda: self.field('Note title') and self.value('Note title') == 'Untitled', 'no new note')
        # The title is ready to be typed over.
        subprocess.run(['xdotool', 'type', '--delay', '15', 'Packing'], check=True)
        key('Return')
        subprocess.run(['xdotool', 'type', '--delay', '15', 'Socks'], check=True)
        self.see('Packing,')
        self.see('Saved')
        self.assertEqual(self.value('Note text'), 'Socks')
        self.screenshot('notes-new')

        # Going on to another note saves at once.
        self.type('Socks and shoes', 'Note text')
        self.open_note('Planning')
        self.open_note('Packing')
        self.assertEqual(self.value('Note text'), 'Socks and shoes')
        key('ctrl+z')
        self.assertEqual(self.value('Note text'), 'Socks and shoes')

        self.press('Delete note')
        self.see('Delete note?')
        self.screenshot('notes-delete')
        self.press('Cancel')
        self.see_no('Delete note?')
        self.press('Delete note')
        self.see('Delete note?')
        # The button in the question has the same name.
        key('Tab')
        key('space')
        self.see_no('Packing,')
        self.see('Select a note to edit')

    def test_preview(self):
        self.launch_notes()
        self.open_note('Planning')
        self.press('Preview')
        self.see('Agenda')
        self.see_text('office closed')
        # The list still has the text as it was typed.
        self.assertFalse([node for node in self.nodes('## Agenda') if 'Offer' not in node.get_name()])
        self.assertIsNone(self.field('Note text'))
        self.screenshot('notes-preview')
        self.press('Preview')
        self.wait(lambda: self.field('Note text'), 'the text does not come back')
        # Going on to another note shows its text.
        self.press('Preview')
        self.open_note('Empty page')
        self.assertEqual(self.value('Note text'), '')
        self.press('Preview')
        self.see('Nothing to preview yet.')

    def test_conflict_is_saved_as_a_copy(self):
        self.launch_notes()
        self.open_note('Planning')
        self.type('conflict', 'Note title')
        self.see_text('changed somewhere else')
        self.screenshot('notes-conflict')
        # The list is drawn again with the other version.
        self.see('Changed elsewhere,')
        # It stays open until that is settled.
        self.press('Lisbon in December,', with_key='Return')
        time.sleep(1)
        self.assertEqual(self.value('Note title'), 'conflict')
        self.press('Save as a copy')
        self.see('conflict (conflicted copy),')
        self.assertEqual(self.value('Note title'), 'conflict (conflicted copy)')
        self.see_no('This note changed')
        self.see('Changed elsewhere,')

    def test_move(self):
        self.launch_notes()
        self.open_note('Lisbon in December')
        self.press('Move note')
        self.screenshot('notes-move')
        self.press('Work')
        self.see('Move note?')
        self.screenshot('notes-move-question')
        self.press('Cancel')
        self.assertNotIn(', Work', self.see('Lisbon in December,').get_name())
        self.type('Lisbon in spring', 'Note title')
        self.press('Move note')
        self.press('Work')
        self.see('Move note?')
        self.press('Move note')
        self.wait(lambda: ', Work' in self.see('Lisbon in spring,').get_name(), 'the note does not move')
        self.wait(lambda: self.value('Note title') == 'Lisbon in spring', 'the moved note is not open')
        # It can go back.
        self.press('Move note')
        self.press('Personal Notes')
        self.see('Move note?')
        self.press('Move note')
        self.wait(lambda: 'Personal Notes' in self.see('Lisbon in spring,').get_name(), 'it does not go back')

    def test_typing_waits_for_the_answer(self):
        """What is typed meanwhile would be lost with the text that the answer replaces."""
        self.launch('--demo', '--slow-notes')
        self.see_month()
        self.wait(self.has_focus, 'the window gets no keys')
        key('alt+4')
        self.see('Lisbon in December,')
        self.open_note('Planning')

        def type_in_vain():
            self.focus(lambda: [self.field('Note text')], 'the text')
            before = self.value('Note text')
            subprocess.run(['xdotool', 'type', '--delay', '15', 'lost'], check=True)
            time.sleep(0.3)
            self.assertNotEqual(before, '')
            self.assertEqual(self.value('Note text'), before)
        self.focus(lambda: [self.field('Note text')], 'the text')
        key('ctrl+n')
        time.sleep(0.5)
        type_in_vain()
        self.assertEqual(self.value('Note title'), 'Planning')
        self.wait(lambda: self.value('Note title') == 'Untitled', 'no new note')
        self.type('Typed after it', 'Note text')

        self.open_note('Planning')
        self.type('conflict', 'Note title')
        self.see_text('changed somewhere else')
        self.press('Save as a copy')
        type_in_vain()
        self.wait(lambda: self.value('Note title') == 'conflict (conflicted copy)', 'no copy')
        self.type('Typed after it', 'Note text')


class TaskTests(AppTestCase):
    """The tasks of the core's made-up account."""

    def launch_tasks(self, **options):
        self.launch_demo(**options)
        key('alt+2')
        self.see('Tax return,')

    def test_list(self):
        self.launch_tasks(has_lists=True)
        for heading in ['Overdue', 'Today', 'Next 7 Days', 'Later', 'No Date', 'Completed', 'Cancelled']:
            self.see(heading)
        self.see('New Task')
        self.screenshot('tasks-light')

        # It repeats, but marking it as done ends all of it.
        self.press('Water the plants')
        self.see_no('Water the plants')
        self.press('Completed', with_key='Return')
        self.see('Water the plants,')
        self.screenshot('tasks-completed')
        self.press('Water the plants')
        self.press('Completed', with_key='Return')
        self.see_no('Bake bread')
        self.see('Water the plants,')

        self.assertFalse(self.is_on(self.controls('Order coffee')[0]))
        self.press('Hide Shared')
        self.see_no('Order coffee')

        # Labels are found as well.
        key('ctrl+f')
        subprocess.run(['xdotool', 'type', 'zuhause'], check=True)
        self.see_no('Water the plants')
        self.see('Tax return,')

    def test_dark(self):
        self.launch_tasks(ADW_DEBUG_COLOR_SCHEME='prefer-dark')
        self.screenshot('tasks-dark')

    def test_create_change_and_delete(self):
        self.launch_tasks()
        self.create('Paint the fence')
        self.press('Due')
        self.choose('Priority', -2)
        self.type('Garden', 'Add Label')
        self.screenshot('task-new')
        self.press('Save')
        self.editor_closes()
        self.assertRegex(self.see('Paint the fence,').get_name(), 'Today, High')
        self.see('Garden')

        self.open_task('Paint the fence')
        self.choose('Status', -3)
        self.type('Paint the shed', 'Title')
        self.press('Save')
        self.editor_closes()
        self.see('Paint the shed,')
        self.see_no('Paint the fence')

        self.open_task('Paint the shed')
        self.press('Delete')
        self.press('Delete Task')
        self.editor_closes()
        self.see_no('Paint the shed')

    def test_editor(self):
        self.launch_tasks()
        self.open_task('Tax return')
        self.screenshot('task-editor')
        key('Escape')
        self.editor_closes()
        for title in ['Order coffee', 'From another app']:
            self.open_task(title)
            self.assertFalse(self.is_on(self.field('Title')), title)
            self.assertFalse(self.controls('Save'), title)
            key('Escape')
            self.editor_closes()

    def test_conflict(self):
        self.launch_tasks()
        self.open_task('Tax return')
        self.type('conflict', 'Title')
        self.press('Save')
        self.see_text('changed elsewhere')
        self.assertEqual(self.value('Title'), 'conflict')
        self.press('Discard and Reload')
        self.wait(lambda: self.value('Title') == 'Tax return', 'the task is not read again', 15)
        self.type('Rescued', 'Title')
        self.press('Save')
        self.editor_closes()
        self.see('Rescued,')

    def test_unsaved_change_is_edited_again(self):
        self.launch_tasks()
        self.create('unconfirmed refused')
        self.save_without_answer()
        # Also from another part of the app.
        key('alt+1')
        self.see('Stand-up,')
        self.press('Check Again')
        self.press('Edit')
        self.wait(lambda: self.field('Title') and self.value('Title') == 'unconfirmed refused',
                  'the editor does not have what was typed')
        self.see_text('refused this change')
        self.type('Rescued', 'Title')
        self.press('Save')
        self.editor_closes()
        self.see_no('Not confirmed by the server')
        key('alt+2')
        self.see('Rescued,')


class ContactTests(AppTestCase):
    """The contacts of the core's made-up account."""

    def launch_contacts(self, **options):
        self.launch_demo(**options)
        key('alt+3')
        self.see('Ada Lovelace')

    def save(self):
        self.press('Save')
        self.contact_closes()

    def test_list_and_card(self):
        self.launch_contacts(has_lists=True)
        self.see('New Contact')
        # The keys of the calendar do not move it while it is not shown.
        key('alt+Right', 'alt+1')
        self.see('New event')
        self.see(f'{datetime.datetime.now(datetime.timezone.utc):%B %Y}')
        key('alt+3')
        self.see('New Contact')
        self.select('Ada Lovelace', 'Write ada@example.org')
        self.screenshot('contacts-light')
        self.press('Remove from Favorites')
        self.see('Add to Favorites')
        self.assertFalse(self.nodes('Ada Lovelace, Favorite'))

        # A label the user wrote in another app, and a birthday without a year.
        self.select('Zoë Müller', 'Boat')
        self.see('29 February')
        self.screenshot('contact-no-year')

        # A card of a read-only address book cannot be edited. A group can.
        self.select('Front Desk', None)
        self.see_no('Edit')
        self.select('Choir', None)
        self.press('Edit')
        self.wait(lambda: self.field('Given Name'), 'the group is not read')
        key('Escape')
        self.contact_closes()

        self.press('Hide Team')
        self.see_no('Front Desk')
        key('ctrl+f')
        subprocess.run(['xdotool', 'type', 'hopper'], check=True)
        self.see_no('Ada Lovelace')
        self.see('Dr. Grace Hopper')

    def test_kept_contact(self):
        """Somebody else has put the phones of the contact in another order, and added one."""
        self.launch_demo()
        self.change_account('kept')
        self.press('Check Again')
        for _ in range(10):
            self.wait(lambda: self.controls('Discard'), 'no question')
            if self.nodes('“Ada Lovelace” was not saved'):
                break
            key('Escape')
            time.sleep(1)
        self.press('Edit')
        self.wait(lambda: self.field('Given Name') and self.value('Given Name') == 'Ada',
                  'the editor does not have what was typed')
        self.press('Save')
        self.contact_closes()
        key('alt+3')
        self.see('New Contact')
        self.select('Ada Lovelace', 'Call +49 30 23125 199')
        self.see('Call +49 30 23125 107')

    def test_dark(self):
        self.launch_contacts(ADW_DEBUG_COLOR_SCHEME='prefer-dark')
        self.select('Ada Lovelace', 'Write ada@example.org')
        self.screenshot('contacts-dark')

    def test_create_change_and_delete(self):
        self.launch_contacts()
        key('ctrl+n')
        self.wait(lambda: self.field('Given Name'), 'the editor does not open')
        # It needs a name.
        self.assertFalse(self.is_on(self.controls('Save')[0]))
        self.type('Emmy', 'Given Name')
        self.type('Noether', 'Family Name')
        self.type('+49 30 23125 106', 'Phone')
        self.screenshot('contact-new')
        self.save()

        self.edit_contact('Emmy Noether', 'Call +49 30 23125 106', 'Emmy')
        self.type('Amalie', 'Given Name')
        self.press('Add Address')
        self.type('Erlangen', 'City')
        self.press('Birthday')
        self.press('No Year')
        self.screenshot('contact-address-and-birthday')
        self.save()
        self.select('Amalie Noether', 'Erlangen')
        self.see('Birthday')
        self.see_no('Emmy Noether')

        self.edit_contact('Amalie Noether', 'Erlangen', 'Amalie')
        self.press('Delete')
        self.press('Delete Contact')
        self.contact_closes()
        self.see_no('Amalie Noether')

    def test_editor_keeps_the_rest(self):
        """What the card says and the editor does not show stays as it is."""
        self.launch_contacts()
        self.edit_contact('Dr. Grace Hopper', 'in winter', 'Grace')
        self.press('Add Email')
        self.type('grace@example.org', 'Email')
        self.save()
        # Also its name, which has a title in front.
        self.select('Dr. Grace Hopper', 'Write grace@example.org')
        self.see('in winter')

        self.edit_contact('Ada Lovelace', 'Write ada@example.org', 'Ada')
        self.screenshot('contact-editor')

    def test_conflict(self):
        self.launch_contacts()
        self.edit_contact('Ada Lovelace', 'Write ada@example.org', 'Ada')
        self.type('conflict', 'Given Name')
        self.type('', 'Family Name')
        self.press('Save')
        self.see_text('changed elsewhere')
        self.assertEqual(self.value('Given Name'), 'conflict')
        self.press('Discard and Reload')
        self.wait(lambda: self.value('Given Name') == 'Ada', 'the contact is not read again', 15)
        self.type('Augusta', 'Given Name')
        self.save()
        self.see('Augusta Lovelace')

    def test_unsaved_change_is_edited_again(self):
        self.launch_contacts()
        key('ctrl+n')
        self.type('unconfirmed refused', 'Given Name')
        self.save()
        self.see_text('Not confirmed by the server')
        self.press('Check Again')
        self.press('Edit')
        self.wait(lambda: self.field('Given Name') and self.value('Given Name') == 'unconfirmed refused',
                  'the editor does not have what was typed')
        self.see_text('refused this change')
        self.type('Rescued', 'Given Name')
        self.save()
        self.see('Rescued')
        self.see_no('Not confirmed by the server')


class KeyboardTests(AppTestCase):
    """Everything that takes the focus has a name for the screen reader, and the Tab key gets to it."""

    def test_main_window(self):
        self.launch_demo()
        problems = []
        for keys, sign in [('ctrl+1', 'Stand-up,'), ('ctrl+2', 'Week '),
                           ('alt+2', 'Tax return,'), ('alt+3', 'Ada Lovelace')]:
            key(keys)
            time.sleep(0.5)
            self.see(sign)
            if keys == 'alt+3':
                self.select('Ada Lovelace', None)
                self.wait(lambda: self.controls('Edit'), 'no card')
            problems += self.look_through(keys)
        self.assertEqual(problems, [])

    def test_editors(self):
        self.launch_demo()
        problems = []
        for area, name, editor in [('alt+1', 'Title', 'event'), ('alt+2', 'Title', 'task'),
                                   ('alt+3', 'Given Name', 'contact')]:
            key(area)
            time.sleep(0.5)
            key('ctrl+n')
            self.wait(lambda: self.field(name), 'the editor does not open')
            problems += self.look_through(editor)
            key('Escape')
            self.wait(lambda: self.field(name) is None, 'the editor does not close')
        self.assertEqual(problems, [])

    def test_sign_in(self):
        self.launch_demo()
        self.sign_out()
        self.wait(lambda: self.field('Email or Username'), 'not signed out')
        self.assertEqual(self.look_through('sign-in'), [])

    def test_banner_moves_the_content(self):
        """Also one that needs a second line."""
        self.launch_demo()
        self.change_account('offline')
        for title in ['Bring the big ladder back to the neighbours', 'Collect the parcel at the post office',
                      'Ask the landlord about the broken window']:
            self.create(title)
            self.save_without_answer()
        key('alt+2')
        self.wait(lambda: self.field('Search'), 'no tasks')
        self.screenshot('banner-two-lines')
        self.assertTrue(self.is_below(self.field('Search'), self.controls('Check Again')[0]))

    def look_through(self, where):
        """Goes round with the Tab key, in the dialog that is open or else in the window, and gives what
        has no name or was not reached."""
        controls = self.wait(self.find_controls, f'{where} has no controls')
        reached, without_name, first = set(), {}, None
        for _ in range(2 * len(controls) + 20):
            key('Tab')
            time.sleep(0.05)
            try:
                here = self.focused(controls)
            except GLib.Error:
                # Something was drawn anew.
                controls = self.wait(self.find_controls, f'{where} has no controls')
                here = self.focused(controls)
            # A row takes the focus itself only when nothing in it does.
            without_name |= {path: self.describe(node) for path, node in here.items() if not node.get_name()}
            if here and here.keys() == first and len(reached) > len(here):
                break
            first = first or here.keys()
            reached |= here.keys()

        def problems():
            controls = self.find_controls()
            nameless = without_name | {path: self.describe(node) for path, node in controls.items()
                                       if node.get_role() != Atspi.Role.LIST_ITEM and not node.get_name()}
            missed = [self.describe(node) for path, node in controls.items() if not self.is_reached(path, node, reached)]
            return True, [f'{where}: no name: {text}' for text in nameless.values()] + [
                f'{where}: not reached: {text}' for text in missed]
        # Looks again when something is drawn anew meanwhile.
        return self.wait(problems, f'{where} does not come to rest')[1]

    @staticmethod
    def focused(controls):
        return {path: node for path, node in controls.items() if has(node, Atspi.StateType.FOCUSED)}

    @staticmethod
    def is_reached(path, node, reached):
        role = node.get_role()
        for other in reached:
            # Itself, or the field in a row.
            if other[:len(path)] == path:
                return True
            # The arrow keys go from row to row.
            if role == Atspi.Role.LIST_ITEM and other[:len(path) - 1] == path[:-1]:
                return True
            # The space key turns the switch of a row on.
            if role not in BUTTON_ROLES and path[:len(other)] == other:
                return True
        return False

    @staticmethod
    def describe(node):
        parent = node.get_parent()
        return f'{node.get_role_name()} “{node.get_name()}” in {parent.get_role_name()} “{parent.get_name()}”'

    def find_controls(self):
        """All that are on and take the focus, by their path in the tree. GTK says that of lists and
        of what scrolls as well, but there the focus goes to what is inside. It leaves the buttons of
        the window out of the Tab key's way, because the desktop has keys for them."""
        roles = TEXT_ROLES | BUTTON_ROLES | {
            Atspi.Role.CHECK_BOX, Atspi.Role.COMBO_BOX, Atspi.Role.LIST_ITEM, Atspi.Role.SPIN_BUTTON}
        controls = {}

        def look(node, path):
            for index in range(node.get_child_count()):
                child = node.get_child_at_index(index)
                if child is None or not has(child, Atspi.StateType.SHOWING) or not has(child, Atspi.StateType.SENSITIVE):
                    continue
                if (child.get_role() in roles and has(child, Atspi.StateType.FOCUSABLE)
                        and child.get_name() not in ('Minimize', 'Maximize', 'Restore', 'Close')):
                    controls[*path, index] = child
                look(child, (*path, index))
        dialogs = [node for node in walk(self.root()) if node.get_role() == Atspi.Role.DIALOG]
        look(dialogs[-1] if dialogs else self.root(), ())
        return controls


class ReminderTests(AppTestCase):
    """The made-up account has two, three seconds after the app has asked for the first time."""

    def setUp(self):
        NOTIFICATIONS.forget()

    def two_are_shown(self):
        self.wait(lambda: len(NOTIFICATIONS.shown) == 2, 'the reminders are not shown', 20)
        event, task = NOTIFICATIONS.shown.values()
        return event, task

    def test_shown_and_clicked(self):
        self.launch_demo(is_installed=True)
        self.turn_reminders_on()
        event, task = self.two_are_shown()
        self.assertEqual(event['title'], 'Stand-up')
        self.assertRegex(event['body'], r', \d\d:\d\d$')
        self.assertEqual([task['title'], task['body']], ['Send the offer', 'Today, 15:00'])

        self.click(event)
        self.is_opened('Stand-up')
        # Nothing comes over what is open.
        self.click(task)
        time.sleep(1)
        self.assertEqual(self.value('Title'), 'Stand-up')
        key('Escape')
        self.editor_closes()
        self.click(task)
        self.is_opened('Send the offer')
        key('Escape')
        self.editor_closes()

        # The next account starts without them, and what is shown goes away.
        key('alt+1')
        self.change_account('somebody')
        self.assertEqual(NOTIFICATIONS.shown, {})
        self.assertEqual(NOTIFICATIONS.removed, {f'reminder-{number}' for number in range(1, 65)})
        time.sleep(5)
        self.assertEqual(NOTIFICATIONS.shown, {})
        self.open_preferences()
        self.assertFalse(self.is_checked('Reminders'))

    def test_without_titles(self):
        self.launch_demo(is_installed=True)
        self.open_preferences()
        self.set_switch('Reminders', True)
        self.assertTrue(self.is_checked('Show Titles'))
        self.set_switch('Show Titles', False)
        event, task = self.two_are_shown()
        self.assertRegex(event['title'], r'^Event at \d\d:\d\d$')
        self.assertEqual([task['title'], task['body']], ['Task due', 'Today, 15:00'])
        self.assertNotIn('Stand-up', str(event))
        # Titles that are shown already go away as well.
        self.set_switch('Show Titles', True)
        self.assertEqual(len(NOTIFICATIONS.shown), 2)
        self.set_switch('Show Titles', False)
        self.wait(lambda: not NOTIFICATIONS.shown, 'they are still shown')

    def test_while_gnome_blocks_them(self):
        self.launch_demo(is_installed=True)
        self.allow_notifications(False)
        self.open_preferences()
        self.see('Notifications are off for this app.')
        self.set_switch('Reminders', True)
        key('Escape')
        self.see_no('Show Titles')
        time.sleep(5)
        self.assertEqual(NOTIFICATIONS.shown, {})
        # What fell due meanwhile was not lost.
        self.allow_notifications(True)
        self.two_are_shown()

        key('ctrl+w')
        self.window_goes()
        self.allow_notifications(False)
        self.wait(self.has_window, 'the window does not come back')
        key('ctrl+w')
        self.assertEqual(self.app.wait(10), 0)

    def test_switches(self):
        # GNOME would show nothing for an app that is not installed.
        self.launch_demo()
        key('ctrl+comma')
        time.sleep(1)
        self.assertFalse(self.controls('Reminders'))
        self.quit()

        self.launch_demo(is_installed=True)
        self.open_preferences()
        for name in ['Show Titles', 'Start at Login']:
            self.assertFalse(self.is_on(self.controls(name)[0]), name)
        self.set_switch('Reminders', True)
        self.set_switch('Start at Login', True)
        self.screenshot('preferences')
        entry = self.home / 'autostart' / f'{self.app_id}.desktop'
        self.assertIn(f'Exec="{BINARY}" --background\n', entry.read_text())
        settings = (self.home / self.app_id / 'settings.ini').read_text()
        self.assertNotIn('demo', settings)
        self.assertNotIn('example', settings)

        self.start_again()
        self.see_month()
        self.two_are_shown()
        key('F10')
        self.screenshot('menu-with-reminders')
        key('Escape')
        # The last one is Quit.
        self.choose_from_menu(-2)
        self.see('0.1.0')
        self.screenshot('about')
        key('Escape')
        self.see_no('0.1.0')
        self.open_preferences()
        self.assertTrue(self.is_checked('Reminders'))
        self.assertTrue(self.is_checked('Start at Login'))
        self.set_switch('Reminders', False)
        self.wait(lambda: not self.is_checked('Start at Login'), 'it still starts at login')
        self.assertFalse(entry.exists())
        self.assertEqual(NOTIFICATIONS.shown, {})
        key('Escape')
        self.see_no('Show Titles')
        key('ctrl+w')
        self.assertEqual(self.app.wait(10), 0)

    def test_closing_hides_the_window(self):
        question = 'Discard changes?'
        self.launch_demo(is_installed=True)
        self.turn_reminders_on()
        key('ctrl+w')
        self.window_goes()
        event, _task = self.two_are_shown()
        self.assertFalse(self.has_window())
        self.click(event)
        self.is_opened('Stand-up')
        self.assertTrue(self.has_window())

        self.type('Picnic', 'Title')
        key('ctrl+w')
        self.see(question)
        self.screenshot('discard-changes')
        self.press('Cancel')
        self.see_no(question)
        self.assertEqual(self.value('Title'), 'Picnic')
        key('ctrl+w')
        self.press('Discard')
        self.window_goes()

        # Opening the app again brings back the window that is there.
        subprocess.run([BINARY, *self.arguments], env=self.environment, timeout=20, check=True)
        self.see('Stand-up,')
        self.assertIsNone(self.field('Title'))
        key('ctrl+q')
        self.assertEqual(self.app.wait(10), 0)

    def test_quitting_without_a_window_asks_first(self):
        question = 'Quit and delete changes?'
        self.launch_demo(is_installed=True)
        # Nothing is stored for this one.
        self.change_account('somebody', remember=False)
        self.turn_reminders_on()
        self.create('unconfirmed')
        self.save_without_answer()
        # The app keeps it, so hiding the window loses nothing.
        key('ctrl+w')
        self.window_goes()
        self.act('quit')
        self.see(question)
        self.assertTrue(self.has_window())
        self.press('Quit')
        self.assertEqual(self.app.wait(10), 0)

    def test_window_comes_back(self):
        """Without an account no reminder comes, and nothing else would say so."""
        self.launch_demo(is_installed=True)
        self.turn_reminders_on()
        for title, shows in [('locked later', 'No Connection'), ('ended later', 'Your session has ended')]:
            self.create(title)
            self.press('Save')
            self.editor_closes()
            key('ctrl+w')
            self.window_goes()
            self.wait(self.has_window, 'the window does not come back', 20)
            self.see(shows)
            if title == 'locked later':
                self.press('Try Again')
                self.see('Stand-up,')

    def test_window_comes_back_right_after_turning_on(self):
        self.launch_demo(is_installed=True)
        self.turn_reminders_on()
        key('ctrl+w')
        self.window_goes()
        self.allow_notifications(False)
        self.wait(self.has_window, 'the window does not come back')

    def test_window_comes_back_for_each_reason(self):
        self.launch_demo(is_installed=True)
        self.turn_reminders_on()
        self.create('locked and ended later')
        self.press('Save')
        self.editor_closes()
        for shows in ['No Connection', 'Your session has ended']:
            key('ctrl+w')
            self.window_goes()
            self.wait(self.has_window, 'the window does not come back', 20)
            self.see(shows)

    def test_start_without_a_window(self):
        self.launch_demo(is_installed=True)
        self.turn_reminders_on()
        self.two_are_shown()
        self.quit()
        NOTIFICATIONS.forget()

        self.start_without_a_window()
        event, _task = self.two_are_shown()
        self.assertFalse(self.has_window())
        self.click(event)
        self.is_opened('Stand-up')
        self.quit()

        # The desktop starts it like this for a click if it was closed. That opens only the app.
        self.start_without_a_window('--gapplication-service')
        self.click(event)
        self.see_month()
        self.assertIsNone(self.field('Title'))
        self.open_preferences()
        self.set_switch('Reminders', False)
        self.quit()

        # Without reminders nothing would say that it runs.
        self.start_without_a_window()
        self.see('Times in ', timeout=30)
        self.assertTrue(self.has_window())


class RealTests(AppTestCase):
    """On the real core."""

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_reminder_without_a_window(self):
        NOTIFICATIONS.forget()
        password = self.new_account('linux-reminders@example.test')
        self.addCleanup(KEYRING.forget_the_session)
        self.launch(is_installed=True)
        self.sign_in(password)
        self.see('First,', timeout=30)
        self.turn_reminders_on()
        self.quit()

        # It rings for an event that a sync brings while there is no window.
        self.start_without_a_window()
        start = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=100)
        self.other_client('add', text=self.event_that_rings('Call', start))
        self.wait(lambda: NOTIFICATIONS.shown, 'the reminder is not shown', 240)
        self.assertFalse(self.has_window())
        [reminder] = NOTIFICATIONS.shown.values()
        self.assertEqual(reminder['title'], 'Call')
        self.assertGreaterEqual(datetime.datetime.now(datetime.timezone.utc), start.replace(microsecond=0))
        self.click(reminder)
        self.is_opened('Call')
        key('Escape')
        self.editor_closes()

        # Without the session there would be no more, so the window says it.
        self.quit()
        KEYRING.forget_the_session()
        self.start_without_a_window()
        self.wait(lambda: self.field('Email or Username'), 'no sign-in', 30)
        self.assertTrue(self.has_window())
        # The same user goes on with them.
        self.sign_in(password)
        self.see('First,', timeout=30)
        self.open_preferences()
        self.assertTrue(self.is_checked('Reminders'))
        key('Escape')
        self.see_no('Show Titles')
        self.sign_out()
        self.wait(lambda: self.field('Email or Username'), 'not signed out', 30)
        self.assertNotIn('Account', (self.home / self.app_id / 'settings.ini').read_text())

    def test_only_one_copy(self):
        self.launch()
        self.wait(lambda: self.field('Email or Username'), 'no sign-in')
        # In the same desktop session the second copy hands over to the first and ends.
        again = subprocess.run([BINARY], env=self.environment, timeout=20, check=False)
        self.assertEqual(again.returncode, 0)
        self.see('Test build. Use a test account.')
        # In another session of the same user it says why it does not start.
        # Its own accessibility bus would take the place of the one the tests use.
        other = subprocess.Popen(['dbus-run-session', '--', BINARY], env={**self.environment, 'GTK_A11Y': 'none'},
                                 start_new_session=True)
        self.addCleanup(other.wait, 10)
        # With the app in it, whose window would stay.
        self.addCleanup(os.killpg, other.pid, signal.SIGTERM)
        time.sleep(5)
        self.assertIsNone(other.poll())
        self.screenshot('already-running')

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_server(self):
        """Another client, with the web app's library, uses the same account."""
        password = os.environ['SS_FIXTURE_PASSWORD']
        self.other_client('signup')
        self.other_client('add', text=self.event('First', 10))

        self.launch(has_lists=True)
        self.sign_in('not-the-password')
        self.see_text('Wrong email')
        self.type(password, 'Password')
        self.press('Sign In')
        self.see('First,', timeout=30)
        self.assertTrue(self.controls('Hide Fixture calendar'))

        # Nobody asks for this sync. The core looks for changes every 30 seconds.
        self.other_client('add', text=self.event('Second', 12))
        self.see('Second,', timeout=90)

        self.create('Third')
        self.press('Save')
        self.see('Third,', timeout=30)
        self.editor_closes()
        self.open('First')
        self.type('Changed', 'Title')
        self.press('Save')
        self.see('Changed,', timeout=30)
        self.editor_closes()
        self.open('Second')
        self.press('Delete')
        self.see('Delete event?')
        self.press('Delete event')
        self.see_no('Second,')
        self.screenshot('server-month')
        contents = ''.join(event['content'] for event in json.loads(self.other_client('show')))
        for title, is_there in [('Changed', True), ('Third', True), ('First', False), ('Second', False)]:
            self.assertEqual(f'SUMMARY:{title}\r\n' in contents, is_there, title)

        # The keyring has the session.
        self.start_again()
        self.see('Third,', timeout=30)
        self.assertFalse(self.field('Email or Username'))

        # Turning two-factor sign-in on ends this session.
        recovery_code = self.other_client('two-factor').split('\n')[0]
        self.wait(lambda: self.nodes('Your session has ended'), 'the session does not end', 90)
        self.see('Third,')
        self.screenshot('session-ended')
        self.press('Sign In')
        self.wait(lambda: self.field('Password'), 'no sign-in')
        self.assertEqual(self.value('Email or Username'), os.environ['SS_FIXTURE_USER'])
        self.type(password, 'Password')
        key('Return')
        self.wait(lambda: self.field('Code'), 'no question for the code', 30)
        self.press('Recovery Code')
        self.type(recovery_code, 'Code')
        key('Return')
        self.wait(lambda: self.field('Code') is None, 'not signed in', 30)
        self.see_no('Your session has ended')
        self.see('Third,')

        self.sign_out()
        self.wait(lambda: self.field('Email or Username'), 'not signed out')
        self.assertFalse(self.nodes('Third,'))
        self.start_again()
        self.wait(lambda: self.field('Email or Username'), 'still signed in', 30)

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_series_this_and_all_future_events(self):
        password = self.new_account('linux-future@example.test')
        self.addCleanup(KEYRING.forget_the_session)
        # From the first day that the month shows, so that all ten are on screen.
        first = datetime.datetime.now(datetime.timezone.utc).replace(day=1)
        first -= datetime.timedelta(days=(first.weekday() + 1) % 7)
        series = self.event('Practice', 15).replace('UID:Practice', 'UID:Practice\r\nRRULE:FREQ=DAILY;COUNT=10')
        today = datetime.datetime.now(datetime.timezone.utc)
        self.other_client('add', text=series.replace(f'{today:%Y%m%d}T', f'{first:%Y%m%d}T'))
        self.launch(has_lists=True)
        self.sign_in(password)
        self.see('Times in ', timeout=30)
        key('ctrl+1')
        self.wait(lambda: self.count('Practice') == 10, 'not the whole series', 30)

        def open_one(title, number):
            self.focus(lambda: self.controls(f'{title},')[number:number + 1], f'{title} {number}')
            key('space')
            self.wait(lambda: self.field('Title'), 'the editor does not open')

        # The first one is the whole series.
        open_one('Practice', 0)
        self.press('Delete')
        self.wait(lambda: self.controls('This event'), 'no question')
        self.assertFalse(self.is_on(self.controls('This and all future events')[0]))
        self.press('Cancel')
        key('Escape')
        self.editor_closes()

        open_one('Practice', 4)
        self.type('Concert', 'Title')
        self.press('Save')
        self.wait(lambda: self.controls('This event'), 'no question')
        self.screenshot('this-and-future')
        self.press('This and all future events')
        self.see('Concert,', timeout=30)
        self.editor_closes()
        self.wait(lambda: (self.count('Practice'), self.count('Concert')) == (4, 6), 'the series is not cut')
        self.screenshot('this-and-future-saved')

        open_one('Concert', 2)
        self.press('Delete')
        self.press('This and all future events')
        self.wait(lambda: self.count('Concert') == 2, 'the later events do not go away')
        self.assertEqual(self.count('Practice'), 4)

        def stored():
            contents = [event['content'] for event in json.loads(self.other_client('show'))]
            return sorted(title for title in ['Practice', 'Concert'] for content in contents
                          if f'SUMMARY:{title}\r\n' in content)
        self.wait(lambda: stored() == ['Concert', 'Practice'], 'the server has something else', 30)
        self.start_again()
        self.see('Times in ', timeout=30)
        key('ctrl+1')
        self.wait(lambda: (self.count('Practice'), self.count('Concert')) == (4, 2), 'not what was stored', 30)

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_server_with_tasks_and_contacts(self):
        """The other client reads what the app has changed. What the app does not know stays."""
        password = self.new_account('linux-items@example.test')
        for kind in ['tasks', 'contacts']:
            self.other_client(kind, 'make')
        for title in ['Water the plants', 'Pay the rent']:
            self.other_client('tasks', 'add', text=self.task(title))
        self.other_client('contacts', 'add', text=self.contact('Ada', 'Lovelace', 102))
        self.other_client('contacts', 'add', text=self.contact('Mary', 'Somerville', 103))
        self.launch(has_lists=True)
        self.sign_in(password)
        self.see('First,', timeout=30)

        key('alt+2')
        self.see('Water the plants,', timeout=30)
        self.assertTrue(self.controls('Hide Fixture tasks'))
        self.open_task('Water the plants')
        self.type('Water the garden', 'Title')
        self.save_item()
        self.see('Water the garden,')
        self.create('Buy soil')
        self.save_item()
        self.see('Buy soil,')
        self.open_task('Pay the rent')
        self.press('Delete')
        self.press('Delete Task')
        self.editor_closes()
        self.see_no('Pay the rent')
        # The notes are not in the list, but the search finds them.
        key('ctrl+f')
        subprocess.run(['xdotool', 'type', 'can is in the shed'], check=True)
        self.see_no('Buy soil')
        self.see('Water the garden,')
        self.screenshot('server-tasks')
        key('Escape')
        self.see('Buy soil,')

        key('alt+3')
        self.see('New Contact')
        self.assertTrue(self.controls('Hide Fixture contacts'))
        self.edit_contact('Ada Lovelace', 'Call +49 30 23125 102', 'Ada')
        self.type('Augusta', 'Given Name')
        self.press('Save')
        self.contact_closes()
        key('ctrl+n')
        self.wait(lambda: self.field('Given Name'), 'the editor does not open')
        self.type('Emmy', 'Given Name')
        self.type('Noether', 'Family Name')
        self.type('+49 30 23125 106', 'Phone')
        self.press('Save')
        self.contact_closes()
        self.edit_contact('Mary Somerville', 'Call +49 30 23125 103', 'Mary')
        self.press('Delete')
        self.press('Delete Contact')
        self.contact_closes()
        self.see_no('Mary Somerville')
        self.select('Augusta Lovelace', 'Call +49 30 23125 102')
        self.screenshot('server-contacts')
        self.check_items(['Water the garden', 'Buy soil'], ['Augusta Lovelace', 'Emmy Noether'])

        self.keep_an_offline_copy()
        # Nothing listens there, so no request gets through.
        self.environment['HTTPS_PROXY'] = 'http://127.0.0.1:9'
        self.start_again()
        self.see('First,', timeout=30)
        key('alt+2')
        self.press('Buy soil')
        self.see_no('Buy soil')
        self.create('Mow the lawn')
        self.save_without_answer()
        self.open_task('Water the garden')
        self.type('Water the trees', 'Title')
        self.save_without_answer()
        key('alt+3')
        self.edit_contact('Augusta Lovelace', 'Call +49 30 23125 102', 'Augusta')
        self.type('Ada', 'Given Name')
        self.press('Save')
        self.contact_closes()
        self.edit_contact('Emmy Noether', 'Call +49 30 23125 106', 'Emmy')
        self.press('Delete')
        self.press('Delete Contact')
        self.contact_closes()
        self.see_no('Emmy Noether')
        self.start_again()
        self.see('First,', timeout=30)
        self.see_text('Not confirmed by the server')
        key('alt+2')
        for title in ['Mow the lawn,', 'Water the trees,']:
            self.assertIn('Not synced yet', self.see(title).get_name())
        self.screenshot('server-tasks-offline')
        key('alt+3')
        self.see('Ada Lovelace')
        self.assertFalse(self.nodes('Emmy Noether'))

        # All of it is sent without being asked for, and once.
        del self.environment['HTTPS_PROXY']
        self.start_again()
        self.see('First,', timeout=30)
        self.wait(lambda: not self.nodes('Not confirmed by the server'), 'the changes are not sent', 60)
        tasks = self.check_items(['Water the trees', 'Buy soil', 'Mow the lawn'], ['Ada Lovelace'])
        self.assertIn('STATUS:COMPLETED', tasks['Buy soil'])
        self.assertNotIn('STATUS:COMPLETED', tasks['Water the trees'])
        self.sign_out()
        self.wait(lambda: self.field('Email or Username'), 'not signed out', 30)

    def save_item(self):
        self.press('Save')
        self.editor_closes()

    def check_items(self, titles, names):
        """The server has these tasks and contacts, each once. The first ones came from the other client."""
        found = []
        for kind, field, expected in [('tasks', 'SUMMARY', titles), ('contacts', 'FN', names)]:
            items = json.loads(self.other_client(kind, 'show'))
            texts = [item['content'].replace('\r\n ', '') for item in items]
            by_name = {re.search(rf'^{field}:(.*?)\r?$', text, re.M)[1]: text for text in texts}
            self.assertEqual(len(items), len(expected), texts)
            self.assertEqual(sorted(by_name), sorted(expected))
            self.assertIn('X-KEPT;X-HOW=well:yes', by_name[expected[0]])
            item = next(item for item in items if 'X-KEPT' in item['content'])
            self.assertEqual(item['meta']['other'], {'kept': True})
            found.append(by_name)
        self.assertIn('can is in the shed', found[0][titles[0]])
        self.assertIn('23125 102', found[1][names[0]])
        return found[0]

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_start_without_a_connection(self):
        password = self.new_account('linux-offline@example.test')
        self.launch()
        self.sign_in(password)
        self.see('First,', timeout=30)

        self.keep_an_offline_copy()
        # Nothing listens there, so no request gets through.
        self.environment['HTTPS_PROXY'] = 'http://127.0.0.1:9'
        self.start_again()
        self.see('First,', timeout=30)
        self.create('Picnic')
        self.save_without_answer()
        self.open('First')
        self.type('Changed', 'Title')
        self.save_without_answer()
        self.start_again()
        for title in ['Picnic,', 'Changed,']:
            self.assertIn('Not synced yet', self.see(title, timeout=30).get_name())
        self.see_text('Not confirmed by the server')
        self.screenshot('server-offline')

        # Both are sent without being asked for, and once.
        del self.environment['HTTPS_PROXY']
        self.start_again()
        self.see('Picnic,', timeout=30)
        self.wait(lambda: not self.nodes('Not confirmed by the server'), 'the changes are not sent', 60)
        self.assertNotIn('Not synced yet', self.see('Picnic,').get_name())
        contents = ''.join(event['content'] for event in json.loads(self.other_client('show')))
        for title, count in [('Picnic', 1), ('Changed', 1), ('First', 0)]:
            self.assertEqual(contents.count(f'SUMMARY:{title}\r\n'), count, title)
        self.sign_out()
        self.wait(lambda: self.field('Email or Username'), 'not signed out', 30)

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_labels_and_reminders_on_the_server(self):
        password = self.new_account('linux-event-reminders@example.test')
        self.addCleanup(KEYRING.forget_the_session)
        self.launch()
        self.sign_in(password)
        self.see('First,', timeout=30)
        self.create('Concert')
        self.type('Music', 'Event labels')
        self.choose('Reminder 1,', -4)
        self.press('Save')
        self.editor_closes()

        def stored():
            events = json.loads(self.other_client('show'))
            return [event['content'] for event in events if 'SUMMARY:Concert' in event['content']]
        [concert] = self.wait(stored, 'the event is not on the server', 30)
        # The label was typed and not added, and is there all the same.
        self.assertIn('CATEGORIES:Music', concert)
        self.assertIn('TRIGGER:-PT30M', concert)
        self.open('Concert')
        self.see('Reminder 1, 30 minutes before')
        self.press('Remove reminder 1')
        self.press('Save')
        self.editor_closes()
        self.wait(lambda: 'VALARM' not in stored()[0], 'the reminder is still there', 30)
        self.assertIn('CATEGORIES:Music', stored()[0])

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_default_reminder_without_an_answer(self):
        """A new event has the reminder at once, also while the server is silent."""
        password = self.new_account('linux-default-reminder@example.test')
        self.addCleanup(KEYRING.forget_the_session)
        line = Line()
        self.addCleanup(line.close)
        self.launch(HTTPS_PROXY=line.address)
        self.sign_in(password)
        self.see('First,', timeout=30)
        self.press('Settings')
        self.focus(lambda: self.controls('Calendar')[-1:], 'the settings of the calendar')
        key('space')
        self.choose('Default reminder for new events,', -2)
        key('alt+1')
        self.see('First,')
        self.keep_an_offline_copy()

        # The app shows what is on this device, and the user does not wait for the server either.
        line.is_held = True
        self.addCleanup(setattr, line, 'is_held', False)
        self.start_again()
        self.see('First,', timeout=30)
        self.create('Concert')
        self.press('Save')
        time.sleep(2)
        line.is_held = False
        self.editor_closes()

        def stored():
            events = json.loads(self.other_client('show'))
            return [event['content'] for event in events if 'SUMMARY:Concert' in event['content']]
        [concert] = self.wait(stored, 'the event is not on the server', 60)
        self.assertRegex(concert, 'TRIGGER:-PT(1H|60M)')

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_preferences_from_another_device(self):
        password = self.new_account('linux-preferences@example.test')
        self.addCleanup(KEYRING.forget_the_session)
        self.other_client('preferences', 'make')

        def choose_elsewhere(clock):
            now = int(time.time() * 1000)
            self.other_client('preferences', 'add', text=json.dumps({
                'schemaVersion': 1, 'updatedAt': now,
                'fields': {'timeFormat': {'value': clock, 'updatedAt': now}}}))

        def is_shown(name):
            return any(has(node, Atspi.StateType.PRESSED) for node in self.controls(name))
        line = Line()
        self.addCleanup(line.close)
        self.launch(HTTPS_PROXY=line.address)
        self.sign_in(password)
        self.see('First,', timeout=30)
        self.press('Settings')
        self.press('Language and time')
        self.wait(lambda: is_shown('24-hour'), 'the clock of the system is not shown')

        # There is nothing to send, and it asks the server all the same.
        choose_elsewhere('12h')
        self.press('Sync account preferences')
        self.see('Preferences synced.', timeout=30)
        self.assertTrue(is_shown('12-hour'))
        key('alt+1')
        self.see('First,')
        choose_elsewhere('24h')
        self.press('Settings')
        self.wait(lambda: is_shown('24-hour'), 'opening the settings does not read them', 30)

        # It starts without a connection, and nobody opens the settings afterwards.
        line.is_cut = True
        self.start_again()
        self.wait(lambda: line.refused, 'it does not try to connect', 90)
        choose_elsewhere('12h')
        line.is_cut = False
        self.see('First, 10:00 AM', timeout=90)

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_first_notebook(self):
        """It is made when the notes are opened, but only after the server said that there is none."""
        password = self.new_account('linux-first-notebook@example.test')
        self.addCleanup(KEYRING.forget_the_session)
        line = Line()
        self.addCleanup(line.close)
        self.launch(HTTPS_PROXY=line.address, has_lists=True)
        self.sign_in(password)
        self.see('First,', timeout=30)

        line.is_cut = True
        key('alt+4')
        self.see('Your first notebook was not created', timeout=90)
        self.screenshot('first-notebook-failed')
        self.assertFalse(self.nodes('Hide Personal Notes'))
        # It asks the user, also after a restart.
        line.is_cut = False
        self.start_again()
        self.see('First,', timeout=30)
        key('alt+4')
        self.see('Your first notebook was not created', timeout=30)
        self.press('Retry')
        self.see('Hide Personal Notes', timeout=30)
        self.see_no('Your first notebook was not created')
        key('ctrl+n')
        self.wait(lambda: self.field('Note title'), 'no new note')
        self.screenshot('first-notebook')
        self.start_again()
        self.see('First,', timeout=30)
        key('alt+4')
        self.see('Untitled,', timeout=30)
        self.assertEqual(len(self.nodes('Hide Personal Notes')), 1)
        # The next account starts on the same page.
        key('alt+1')
        self.sign_out()
        self.wait(lambda: self.field('Email or Username'), 'not signed out', 30)

        # Another device was first.
        password = self.new_account('linux-second-device@example.test')
        self.sign_in(password)
        self.see('First,', timeout=30)
        self.other_client('notes', 'make')
        key('alt+4')
        self.see('Hide Fixture notes', timeout=60)
        time.sleep(3)
        self.assertFalse(self.nodes('Hide Personal Notes'))

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_move_a_note(self):
        """The other client has it in one notebook, then in none of that name, then back with the same text."""
        password = self.new_account('linux-move@example.test')
        self.addCleanup(KEYRING.forget_the_session)
        self.other_client('notes', 'make')
        self.other_client('notes', 'make', 'Archive')
        self.other_client('notes', 'add', text='# Oats\n\n- [ ] Milk')

        def stored():
            return json.loads(self.other_client('notes', 'show'))

        def move_to(name):
            self.press('Move note')
            self.press(name)
            self.see('Move note?')
            self.press('Move note')
        self.launch()
        self.sign_in(password)
        self.see('First,', timeout=30)
        key('alt+4')
        self.see('fixture,', timeout=30)
        self.press('fixture,', with_key='Return')
        self.type('Shopping', 'Note title')
        move_to('Archive')
        self.wait(lambda: not stored(), 'the note stays where it was', 30)
        self.wait(lambda: self.value('Note title') == 'Shopping', 'the moved note is not open')
        self.start_again()
        self.see('First,', timeout=30)
        key('alt+4')
        self.see('Shopping,', timeout=30)
        self.assertEqual(len(self.nodes('Shopping,')), 1)
        self.press('Shopping,', with_key='Return')
        move_to('Fixture notes')
        [note] = self.wait(stored, 'the note does not come back', 30)
        self.assertEqual(note['content'], '# Oats\n\n- [ ] Milk')
        self.assertEqual((note['meta']['name'], note['meta']['other']), ('Shopping', {'kept': True}))

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_note_that_the_fields_cannot_show(self):
        """GTK takes no NUL character. Looking at such a note must not change it."""
        password = self.new_account('linux-notes@example.test')
        self.addCleanup(KEYRING.forget_the_session)
        self.other_client('notes', 'make')
        self.other_client('notes', 'add', text='One\0two')
        self.launch()
        self.sign_in(password)
        self.see('First,', timeout=30)
        key('alt+4')
        self.see('fixture,', timeout=30)
        self.press('fixture,', with_key='Return')
        self.see('Read-only')
        self.assertEqual(self.value('Note text'), 'One\ufffdtwo')
        self.focus(lambda: [self.field('Note text')], 'the text')
        subprocess.run(['xdotool', 'type', '--delay', '15', 'more'], check=True)
        key('alt+1')
        self.see('Times in ')
        time.sleep(3)
        [note] = json.loads(self.other_client('notes', 'show'))
        self.assertEqual(note['content'], 'One\0two')

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_store_that_fails(self):
        """The keyring does not work, or is locked. This stops the server, so it has to be the last test."""
        password = self.new_account('linux-keyring@example.test')
        self.launch()
        self.sign_in(password)
        self.see('First,', timeout=30)

        # The stored session cannot be read, and a new one cannot be stored.
        KEYRING.break_down()
        self.start_again()
        self.sign_in(password)
        self.see('Your session could not be stored', timeout=30)
        self.screenshot('session-not-stored')
        self.press('OK')
        self.see('First,', timeout=30)
        # What was stored before cannot be deleted, and the server cannot end a session it is not told of.
        self.sign_out()
        self.see('You are still signed in', timeout=30)
        self.press('OK')
        self.see('First,')

        # It is still there.
        KEYRING.mend()
        self.start_again()
        self.see('First,', timeout=30)
        self.assertFalse(self.field('Email or Username'))

        # Now the keyring stays locked, and the server is not there to end this session.
        KEYRING.lock()
        self.stop_the_server()
        self.sign_out()
        self.wait(self.keyring_question, 'nobody asks to unlock the keyring', 30)
        self.screenshot('keyring-locked')
        key('Escape')
        self.see('You are still signed in', timeout=30)
        self.screenshot('still-signed-in')
        self.press('OK')
        self.see('First,')

    @unittest.skipUnless('SS_FIXTURE_SERVER' in os.environ, 'run.mjs starts the server')
    def test_no_keyring(self):
        """Without a Secret Service nothing is stored, and signing out works."""
        password = self.new_account('linux-no-keyring@example.test')
        # A message bus that knows of no services. The app gets to the accessibility bus without it.
        settings = pathlib.Path(tempfile.mkdtemp(), 'bus.conf')
        settings.write_text('''<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
              "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
            <busconfig>
              <type>session</type>
              <listen>unix:tmpdir=/tmp</listen>
              <policy context="default">
                <allow send_destination="*" eavesdrop="true"/>
                <allow eavesdrop="true"/>
                <allow own="*"/>
              </policy>
            </busconfig>''')
        bus = subprocess.Popen(['dbus-daemon', f'--config-file={settings}', '--print-address', '--nofork'],
                               stdout=subprocess.PIPE, text=True)
        self.addCleanup(bus.wait, 10)
        self.addCleanup(bus.stdout.close)
        self.addCleanup(bus.terminate)
        accessibility = KEYRING.bus.call_sync('org.a11y.Bus', '/org/a11y/bus', 'org.a11y.Bus', 'GetAddress',
                                              None, None, Gio.DBusCallFlags.NONE, -1).unpack()[0]
        self.launch(DBUS_SESSION_BUS_ADDRESS=bus.stdout.readline().strip(), AT_SPI_BUS_ADDRESS=accessibility)
        self.sign_in(password)
        self.see('Your session could not be stored', timeout=30)
        self.press('OK')
        self.see('First,', timeout=30)
        self.sign_out()
        self.wait(lambda: self.field('Email or Username'), 'not signed out', 30)
        self.start_again()
        self.wait(lambda: self.field('Email or Username'), 'no sign-in', 30)

    def new_account(self, user):
        """An account of its own with one event. Gives the password."""
        change = unittest.mock.patch.dict(os.environ, SS_FIXTURE_USER=user)
        change.start()
        self.addCleanup(change.stop)
        self.other_client('signup')
        self.other_client('add', text=self.event('First', 10))
        return os.environ['SS_FIXTURE_PASSWORD']

    def sign_in(self, password):
        self.wait(lambda: self.field('Email or Username'), 'no sign-in', 30)
        self.press('Own Server')
        self.type(os.environ['SS_FIXTURE_SERVER'], 'Address (https://)')
        self.type(os.environ['SS_FIXTURE_USER'], 'Email or Username')
        self.type(password, 'Password')
        self.press('Sign In')

    def stop_the_server(self):
        server = urllib.parse.urlsplit(os.environ['SS_FIXTURE_SERVER'])

        def is_down():
            try:
                socket.create_connection((server.hostname, server.port), 1).close()
            except OSError:
                return True
            return False
        os.kill(int(os.environ['SS_FIXTURE_RUNNER']), signal.SIGUSR2)
        self.wait(is_down, 'the server does not stop', 30)

    @staticmethod
    def keyring_question():
        """The desktop asks this, not the app."""
        return subprocess.run(['xdotool', 'search', '--onlyvisible', '--class', 'gcr-prompter'],
                              stdout=subprocess.PIPE, check=False).stdout

    @staticmethod
    def other_client(*words, text=''):
        return subprocess.run(['node', SECOND_CLIENT, *words], input=text, text=True, check=True,
                              stdout=subprocess.PIPE).stdout.strip()

    @staticmethod
    def task(title):
        return '\r\n'.join([
            'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other//App//EN', 'BEGIN:VTODO', f'UID:{title}',
            'DTSTAMP:20261201T080000Z', f'SUMMARY:{title}', 'DESCRIPTION:The can is in the shed',
            'X-KEPT;X-HOW=well:yes', 'END:VTODO', 'END:VCALENDAR', ''])

    @staticmethod
    def contact(given, family, phone):
        return '\r\n'.join([
            'BEGIN:VCARD', 'VERSION:3.0', f'UID:{given}', f'FN:{given} {family}', f'N:{family};{given};;;',
            f'TEL;TYPE=WORK:+49 30 23125 {phone}', 'X-KEPT;X-HOW=well:yes', 'END:VCARD', ''])

    @staticmethod
    def event(title, hour):
        day = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d')
        return '\r\n'.join([
            'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', f'UID:{title}', f'SUMMARY:{title}',
            f'DTSTART:{day}T{hour}0000Z', f'DTEND:{day}T{hour}3000Z', 'END:VEVENT', 'END:VCALENDAR', ''])

    @staticmethod
    def event_that_rings(title, start):
        return '\r\n'.join([
            'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', f'UID:{title}', f'SUMMARY:{title}',
            f'DTSTART:{start:%Y%m%dT%H%M%SZ}', 'DURATION:PT30M', 'BEGIN:VALARM', 'ACTION:DISPLAY',
            'DESCRIPTION:Reminder', 'TRIGGER:PT0S', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR', ''])


if __name__ == '__main__':
    SCREENSHOTS.mkdir(parents=True, exist_ok=True)
    Atspi.init()
    KEYRING = Keyring()
    KEYRING.start()
    NOTIFICATIONS = Notifications()
    NOTIFICATIONS.start()
    window_manager = subprocess.Popen(['openbox'])
    try:
        unittest.main(argv=sys.argv[:1], verbosity=2)
    finally:
        window_manager.terminate()
