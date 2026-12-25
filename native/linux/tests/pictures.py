# SPDX-License-Identifier: AGPL-3.0-only
"""Takes pictures of the app that can be laid beside those of the web app, with native/parity/compare.py.

    xvfb-run -s '-screen 0 1280x837x24' dbus-run-session -- /usr/bin/python3 pictures.py <app> <folder>

Both show the made-up account on Thursday, 24 December 2026, at 10:05 in Berlin, with weeks that start
on Monday and a clock of twelve hours. The bar of the window, which the web has not, is cut off.
"""
import subprocess
import time
import unittest

import ui
from ui import Atspi, has, key

WIDTH, HEIGHT = 1280, 800
# The bar of the window: 36 and a line.
ABOVE = 37


class Pictures(ui.AppTestCase):
    def test_light(self):
        self.take_all('light', 'default')

    def test_dark(self):
        self.take_all('dark', 'prefer-dark')

    def take_all(self, theme, scheme):
        self.theme = theme
        self.launch(
            '--demo', zone='Europe/Berlin', is_installed=True, clock='12h', ADW_DEBUG_COLOR_SCHEME=scheme,
            SILENTSUITE_DEMO_NOW='2026-12-24T10:05:00', LC_TIME='en_GB.UTF-8', has_lists=True)
        self.see('Stand-up,', timeout=30)
        self.wait(self.has_focus, 'the window gets no keys')
        # Without its borders the window has just the size of the web page.
        subprocess.run(['xdotool', 'mousemove', '300', '15', 'click', '--repeat', '2', '--delay', '80', '1'],
                       check=True)
        self.see('Collapse sidebar')

        key('ctrl+1')
        self.take('calendar-month')
        key('ctrl+2')
        self.take('calendar-week')
        for name, calendar in [('calendar-menu-default', 'Personal'), ('calendar-menu', 'Work'),
                               ('calendar-menu-shared', 'Team holidays')]:
            self.click_on(f'Open {calendar} actions')
            self.see('Change color')
            self.take(name)
            key('Escape')
            self.see_no('Change color')
        self.click_on('Hide Work')
        self.see('Show Work')
        self.take('calendar-hidden')
        self.click_on('Show Work')
        for name, button, item in [('shell-theme-menu', 'Toggle theme', 'System'),
                                   ('shell-account-menu', 'User menu', 'Log out')]:
            self.click_on(button)
            self.see(item)
            self.take(name)
            key('Escape')
            self.see_no(item)
        self.point_at('Sync now')
        self.take('shell-sync', keeps_pointer=True)
        self.point_at('Contacts')
        self.take('shell-hover-navigation', keeps_pointer=True)
        self.away()
        self.focus(lambda: self.controls('Contacts'), 'the page in the sidebar')
        self.take('shell-focus-navigation')

        pages = [('tasks', 'Tasks'), ('notes', 'Notes'), ('contacts', 'Contacts'), ('calendar', 'Calendar')]
        for name, page in pages[:-1]:
            self.click_on(page)
            self.take(f'{name}-list')
        self.click_on('Settings')
        self.take('app-settings')
        self.click_on('Calendar')
        self.click_on('Add calendar')
        self.see('Not available yet')
        self.take('app-not-yet')
        key('Escape')
        self.see_no('Not available yet')

        self.click_on('Collapse sidebar')
        self.see('Expand sidebar')
        self.point_at('Contacts')
        self.take('shell-collapsed-hover', keeps_pointer=True)
        for name, page in pages:
            self.click_on(page)
            self.take(f'shell-collapsed-{name}')

    def point_at(self, name):
        def is_there():
            return [node for node in self.controls(name) if has(node, Atspi.StateType.SHOWING)]
        node = self.wait(is_there, f'“{name}” is not there')[0]
        place = node.get_extents(Atspi.CoordType.WINDOW)
        subprocess.run(['xdotool', 'mousemove', str(place.x + place.width // 2), str(place.y + place.height // 2)],
                       check=True)
        time.sleep(0.3)

    def click_on(self, name):
        self.point_at(name)
        subprocess.run(['xdotool', 'click', '1'], check=True)
        time.sleep(0.3)

    @staticmethod
    def away():
        subprocess.run(['xdotool', 'mousemove', str(WIDTH - 1), str(HEIGHT + ABOVE - 1)], check=True)

    def take(self, name, keeps_pointer=False):
        if not keeps_pointer:
            self.away()
        time.sleep(0.5)
        subprocess.run(
            ['import', '-window', 'root', '-crop', f'{WIDTH}x{HEIGHT}+0+{ABOVE}', '+repage', '-depth', '8',
             f'PNG24:{ui.SCREENSHOTS / f"{name}-{self.theme}-1280.png"}'], check=True)


if __name__ == '__main__':
    ui.SCREENSHOTS.mkdir(parents=True, exist_ok=True)
    Atspi.init()
    window_manager = subprocess.Popen(['openbox'])
    # Without it what is around a menu would be black in place of its shadow.
    compositor = subprocess.Popen(['xcompmgr'])
    time.sleep(1)
    try:
        unittest.main(argv=['pictures.py'], verbosity=2)
    finally:
        compositor.terminate()
        window_manager.terminate()
