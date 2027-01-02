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

    def start_demo(self, scheme):
        self.launch(
            '--demo', zone='Europe/Berlin', is_installed=True, clock='12h', ADW_DEBUG_COLOR_SCHEME=scheme,
            SILENTSUITE_DEMO_NOW='2026-12-24T10:05:00', LC_TIME='en_GB.UTF-8', has_lists=True)
        self.see('Stand-up,', timeout=30)
        self.wait(self.has_focus, 'the window gets no keys')
        # Without its borders the window has just the size of the web page.
        subprocess.run(['xdotool', 'mousemove', '300', '15', 'click', '--repeat', '2', '--delay', '80', '1'],
                       check=True)
        self.see('Collapse sidebar')

    def take_all(self, theme, scheme):
        self.theme = theme
        self.start_demo(scheme)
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
            if name == 'notes':
                self.click_on('Lisbon in December,')
                self.see('Delete note')
                self.take('notes-open')
                self.click_on('Preview')
                self.see('Note preview')
                self.take('notes-preview')
        self.click_on('Settings')
        self.see('Connected server')
        self.take('app-settings')
        self.click_on('Language and time')
        self.see('12-hour')
        self.take('settings-region')
        self.click_on('Calendar')
        self.see('Monday')
        self.take('settings-calendar')
        self.click_on('Security')
        self.see('Not available yet')
        self.take('app-settings-security')
        self.click_on('Tasks')
        self.click_on('Calendar')
        self.click_on('New calendar')
        self.see('Not available yet')
        self.take('app-not-yet')
        key('Escape')
        self.see_no('Not available yet')

        for name, button in [
            ('theme', 'Toggle theme'), ('sync', 'Sync now'), ('new-calendar', 'New calendar'),
            ('hide', 'Hide Personal'), ('actions', 'Open Personal actions'), ('month', 'Previous month')]:
            self.point_at(button)
            self.take(f'hint-{name}', keeps_pointer=True)
        self.click_on('Notes')
        self.point_at('New notebook')
        self.take('hint-new-notebook', keeps_pointer=True)
        self.click_on('Tasks')
        self.point_at('New task list')
        self.take('hint-new-task-list', keeps_pointer=True)
        self.click_on('Contacts')
        self.point_at('New address book')
        self.take('hint-new-address-book', keeps_pointer=True)
        self.click_on('Calendar')
        # The keyboard shows it as well, here for the first calendar. It lies over the button below it.
        key(*['shift+Tab'] * 7)
        self.take('hint-by-key')
        self.click_on('Open Work actions')
        self.see('Change color')
        key('Escape')
        self.see_no('Change color')

        self.click_on('Collapse sidebar')
        self.see('Expand sidebar')
        self.point_at('Contacts')
        self.take('shell-collapsed-hover', keeps_pointer=True)
        for name, page in pages:
            self.click_on(page)
            self.take(f'shell-collapsed-{name}')

    def test_calendar_light(self):
        self.take_calendar('light', 'default')

    def test_calendar_dark(self):
        self.take_calendar('dark', 'prefer-dark')

    def take_calendar(self, theme, scheme):
        self.theme = theme
        self.start_demo(scheme)
        key('alt+Left')
        self.see('Late train,')
        self.take('calendar-week-previous')
        key('ctrl+t')
        self.see('Planning,')
        self.point_at('Planning,')
        self.take('calendar-hover-event', keeps_pointer=True)
        self.point_at('New event')
        self.take('calendar-hover-button', keeps_pointer=True)
        self.away()
        self.focus(lambda: self.controls('Today'), '“Today”')
        self.take('calendar-focus-today')
        for name, text in [('search', 'l'), ('search-none', 'xyz')]:
            self.type(text, 'Search events')
            self.wait(lambda: self.nodes('No results') if text == 'xyz' else self.nodes('Late train, Personal'),
                      'the search does not end')
            self.take(f'calendar-{name}')
        self.type('', 'Search events')

        self.click_on('New event')
        self.wait(lambda: self.field('Title'), 'no editor')
        self.take('calendar-new')
        self.click_on('All day')
        self.take('calendar-new-all-day')
        self.click_on('All day')
        self.type('Concert', 'Title')
        self.type('Philharmonie', 'Location')
        self.open_rule('Weekly', -3)
        self.focus(lambda: [self.field('Title')], 'the title')
        key('End')
        self.roll(4)
        self.take('calendar-new-open')
        self.end('calendar-new-open-end')
        self.click_on('Cancel')
        self.editor_closes()

        self.pick('Planning')
        self.take('calendar-edit-series-top')
        self.type('Planning and review', 'Title')
        self.click_on('Done')
        self.see('Edit recurring event')
        self.take('calendar-series-question')
        self.click_on('Cancel')
        self.see_no('Edit recurring event')
        self.end('calendar-edit-series-end')
        self.click_on('Delete event')
        self.see('Delete recurring event')
        self.take('calendar-series-delete')
        self.click_on('Cancel')
        self.see_no('Delete recurring event')
        self.press('Custom')
        self.see('Simple')
        self.end('calendar-edit-series')
        self.press('Cancel')
        self.editor_closes()

        self.pick('Office closed')
        self.take('calendar-read-only')
        key('Escape')
        self.editor_closes()
        self.pick('Lisbon')
        self.take('calendar-edit-all-day')
        key('Escape')
        self.editor_closes()
        key('ctrl+1')
        self.see('Zahnarzt Müller,')
        self.pick('Zahnarzt Müller')
        self.take('calendar-edit')
        self.end('calendar-edit-end')
        self.click_on('Delete event')
        self.see('Delete event?')
        self.take('calendar-delete')
        self.click_on('Cancel')
        self.see_no('Delete event?')
        self.press('Cancel')
        self.editor_closes()

        for title in ['One', 'Two', 'Three', 'Four', 'Five']:
            self.create(title)
            self.press('Save')
            self.editor_closes()
        self.see('2 more events,')
        self.away()
        self.take('calendar-month-more')
        key('ctrl+2')
        self.see('Week ')
        self.take('calendar-week-overlap')

    def pick(self, title):
        self.press(f'{title},')
        self.is_opened(title)

    def open_rule(self, name, index):
        self.choose('Repeat frequency,', index)
        self.see(f'Repeat frequency, {name}')
        self.press('Custom')
        self.see('Simple')

    def end(self, name):
        """The end of the dialog, which is too high for the window."""
        self.roll(5)
        self.take(name)

    @staticmethod
    def roll(button):
        """Turns the wheel over the dialog, up with 4 and down with 5."""
        subprocess.run(['xdotool', 'mousemove', '640', '500', 'click', '--repeat', '15', '--delay', '30', str(button)],
                       check=True)

    def point_at(self, name):
        def is_there():
            return [node for node in self.controls(name) if has(node, Atspi.StateType.SHOWING)][-1:]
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
