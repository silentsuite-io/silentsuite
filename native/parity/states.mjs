// What the reference pictures show. Each entry starts from a freshly loaded `path`; `open` brings the
// page into the state, `after` undoes what the browser would remember. With `whole`, there is a second
// picture `<state>-full` in a window as tall as the content. The pointer stays only for `pointer`.

const button = (root, name, exact = true) => root.getByRole('button', { name, exact })
const dialog = page => page.getByRole('dialog').last()
const main = page => page.locator('#main-content')
const sidebar = page => page.getByRole('navigation', { name: 'Main navigation' })
const event = (page, title) => page.locator('.sx__event:visible', { hasText: title }).first()
const task = (page, title) => main(page).locator('div.group', { hasText: title }).first()
async function addContactField(page, key, label, value, kind) {
  const form = main(page)
  await button(form, 'More fields').click()
  await form.getByRole('combobox', { name: 'Add field', exact: true }).selectOption(key)
  if (kind) await form.getByRole('combobox', { name: 'Label', exact: true }).last().selectOption(kind)
  const field = form.getByRole('textbox', { name: label, exact: true }).last()
  await field.fill(value)
  await field.blur()
  await form.getByRole('button', { name: 'Remove ' + label, exact: true }).last().waitFor()
  await button(form, 'More fields').scrollIntoViewIfNeeded()
}

// The edit pane saves on blur. Remove sample fields before the next width.
async function removeContactFields(page, labels) {
  for (const label of labels) {
    const remove = button(main(page), 'Remove ' + label)
    const count = await remove.count()
    await remove.last().click()
    await remove.nth(count - 1).waitFor({ state: 'detached' })
  }
  await button(main(page), 'Done').click()
  await button(main(page), 'Edit contact').waitFor()
}

const contact = (page, name) => main(page).getByRole('button', { name: new RegExp(`^(?!Add|Remove).*${name}`) }).first()
const note = (page, title) => main(page).getByRole('list').getByRole('button', { name: title }).first()
const moneyColor = page => main(page).locator('input[type=color][aria-label="Change label Money color"]')
let previousMoneyColor
async function openCalendarSidebar(page) {
  const expand = button(page, 'Expand sidebar')
  if (await expand.isVisible()) await expand.click()
}

async function closeCalendarSidebar(page) {
  if (page.viewportSize().width === 768) await button(page, 'Collapse sidebar').click()
}

const month = page => button(page, 'Month').click()

async function openEvent(page, title) {
  await event(page, title).click()
  await dialog(page).waitFor()
}
async function openNote(page, title) {
  await note(page, title).click()
  await main(page).getByRole('textbox', { name: 'Note title' }).waitFor()
}
/** Focus as after a press of Tab, so that the focus ring shows. */
async function focusByKey(page, target) {
  await page.keyboard.press('Shift')
  await target.focus()
}

const search = (label, words) => async page => {
  const field = main(page).getByLabel(label).locator('visible=true')
  await field.fill(words)
  await field.blur()
  await page.waitForTimeout(500)
}

export const signedOut = [
  { name: 'signin-form', path: '/login', what: 'Sign-in', whole: true },
  { name: 'signin-reveal', path: '/login', what: 'Show the sample password',
    open: async page => {
      await page.getByLabel('Password', { exact: true }).fill('Sample only')
      await button(page, 'Show password').click()
      await button(page, 'Hide password').waitFor()
    } },
  { name: 'signin-server', path: '/login', what: 'Sign-in with the server address open', whole: true,
    open: page => page.getByText('Advanced Settings').click() },
  { name: 'signin-missing', path: '/login', what: 'Sign-in, sent without a password', whole: true,
    open: async page => {
      await page.getByLabel('Email address').fill('demo@example.com')
      await button(page, 'Log in').click()
      await page.getByText('Password is required').waitFor()
    } },
  { name: 'signin-wrong', path: '/login', what: 'Sign-in with a wrong password', whole: true,
    open: async page => {
      await page.getByLabel('Email address').fill('demo@example.com')
      await page.getByLabel('Password', { exact: true }).fill('not the password')
      await button(page, 'Log in').click()
      await button(page, 'Log in').locator('visible=true').waitFor()
      await page.waitForTimeout(1500)
    } },
  { name: 'signup-first', path: '/signup', what: 'Sign-up, first step', whole: true },
  { name: 'signup-filled', path: '/signup', what: 'Sign-up, first step filled in, server address open', whole: true,
    open: async page => {
      await page.locator('#email').fill('demo@example.com')
      await page.locator('#confirmEmail').fill('demo@example.org')
      await page.locator('#password').fill('Correct horse 7')
      await page.locator('#confirmPassword').fill('Correct horse')
      await page.locator('#confirmPassword').blur()
      await page.getByText('Advanced Settings').click()
    } },
]

export const empty = [
  { name: 'empty-calendar', path: '/calendar', what: 'Calendar without events' },
  { name: 'empty-tasks', path: '/tasks', what: 'No tasks yet' },
  { name: 'empty-contacts', path: '/contacts', what: 'No contacts yet' },
  { name: 'empty-notes', path: '/notes', what: 'No notes yet' },
]

const settings = [
  ['region', 'Region'], ['appearance', 'Appearance'], ['calendar', 'Calendar'], ['extras', 'Extras'],
  ['language', 'Language (shown in the desktop build only)'], ['security', 'Security'],
  ['sharing', 'Sharing'], ['external-sharing', 'External sharing, the second tab of Sharing'], ['import', 'Import'],
  ['export', 'Export'], ['mobile', 'Mobile app'], ['desktop', 'Desktop bridge'], ['experimental', 'Experimental'],
  ['report', 'Report a problem'],
].map(([page, what]) => ({ name: `settings-${page}`, path: `/settings/${page}`, what: `Settings, ${what}`, whole: true }))

export const signedIn = [
  // Right after signing in: with the user's own server, the web app forgets the address on a reload.
  { name: 'calendar-week', what: 'Week' },
  { name: 'calendar-picker', what: 'Month and year picker in Week',
    open: async page => {
      await main(page).locator('button[aria-haspopup=dialog]:visible').filter({ hasText: '2026' }).click()
      await dialog(page).getByRole('combobox').waitFor()
    }, after: page => page.keyboard.press('Escape') },
  { name: 'shell-sync', pointer: true, what: 'Pointer on the sync state', open: page => button(page, 'Sync now').hover() },
  { name: 'shell-theme-menu', what: 'Menu for light and dark', open: page => button(page, 'Toggle theme').click(),
    after: page => page.keyboard.press('Escape') },
  { name: 'shell-account-menu', what: 'Account menu', open: async page => {
      const account = button(page, 'User menu')
      if (page.viewportSize().width >= 1280 && !(await account.innerText()).includes('demo@example.com')) {
        throw new Error('Capture the account menu before reloading the signed-in page')
      }
      await account.click()
    },
    after: page => page.keyboard.press('Escape') },
  { name: 'settings-account', what: 'Settings, Account', whole: true,
    open: async page => {
      await button(page, 'User menu').click()
      await page.getByRole('menuitem', { name: 'Account settings' }).click()
      await page.getByRole('heading', { name: 'Profile' }).waitFor()
    } },

  // Calendar
  { name: 'calendar-month', path: '/calendar', what: 'Month', open: month },
  { name: 'calendar-week-previous', path: '/calendar', what: 'Another week, with an event over midnight',
    open: page => button(main(page), 'Previous').locator('visible=true').click() },
  { name: 'calendar-hover-event', pointer: true, path: '/calendar', what: 'Pointer on an event', open: page => event(page, 'Planning').hover() },
  { name: 'calendar-hover-button', pointer: true, path: '/calendar', what: 'Pointer on New event', open: page => button(page, 'New event').locator('visible=true').hover() },
  { name: 'calendar-focus-today', path: '/calendar', what: 'Keyboard focus on Today',
    open: page => focusByKey(page, button(main(page), 'Today').locator('visible=true')) },
  { name: 'calendar-new', path: '/calendar', what: 'New event, as it opens', whole: true,
    open: async page => { await button(page, 'New event').locator('visible=true').click(); await dialog(page).waitFor() } },
  { name: 'calendar-new-open', path: '/calendar', what: 'New event with every section open', whole: true,
    open: async page => {
      await button(page, 'New event').locator('visible=true').click()
      const form = dialog(page)
      await form.getByLabel('Event title').fill('Concert')
      await form.getByLabel('Event location').fill('Philharmonie')
      await form.getByLabel('Repeat frequency').selectOption('WEEKLY')
      await button(form, 'Custom').click()
      await button(form, '+ Add').click()
      await form.getByLabel(/^Reminder \d$/).last().selectOption('custom')
      await form.getByLabel('Event description').fill('Tickets are at the box office.')
      await form.getByLabel('Event title').focus()
    } },
  ...[false, true].map(allDay => ({
    name: allDay ? 'calendar-reminders-all-day' : 'calendar-reminders',
    path: '/calendar', what: allDay ? 'All-day reminder clock' : 'Custom reminder interval',
    open: async page => {
      await button(page, 'New event').locator('visible=true').click()
      const form = dialog(page)
      await form.getByLabel('Event title').fill('Concert')
      if (allDay) await form.getByText('All day').click()
      await button(form, '+ Add').click()
      const row = form.getByLabel(/^Reminder \d+$/).last()
      if (allDay) {
        await row.selectOption('1')
        await form.getByLabel(/^Reminder \d+ time$/).last().waitFor()
      } else {
        await row.selectOption('custom')
        await form.getByLabel(/^Custom reminder \d+ minutes before$/).last().fill('45')
      }
      await row.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
    },
  })),
  { name: 'calendar-new-all-day', path: '/calendar', what: 'New event for a whole day', whole: true,
    open: async page => {
      await button(page, 'New event').locator('visible=true').click()
      await dialog(page).getByText('All day').click()
    } },
  { name: 'calendar-edit', path: '/calendar', what: 'Edit an event', whole: true,
    open: async page => { await month(page); await openEvent(page, 'Zahnarzt') } },
  { name: 'calendar-repeat', path: '/calendar', what: 'Repeat every two weeks for ten occurrences', whole: true,
    open: async page => {
      await openEvent(page, 'Planning')
      const form = dialog(page)
      await button(form, 'Custom').click()
      await form.locator('input[name="recurrence-end"]').nth(1).check()
      const count = form.locator('input[type="number"][max="999"]').last()
      if (await count.inputValue() !== '10') throw new Error('Expected ten occurrences')
      await count.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
    } },
  { name: 'calendar-edit-series', path: '/calendar', what: 'Edit a series with every section open', whole: true,
    open: async page => {
      await openEvent(page, 'Planning')
      await button(dialog(page), 'Custom').click()
      await button(dialog(page), '+ Add').click()
    } },
  { name: 'calendar-edit-all-day', path: '/calendar', what: 'Edit an event of several days', whole: true,
    open: page => openEvent(page, 'Lisbon') },
  { name: 'calendar-read-only', path: '/calendar', what: 'An event that can only be read', whole: true,
    open: page => openEvent(page, 'Office closed') },
  { name: 'calendar-series-question', path: '/calendar', what: 'Which events of the series to change',
    open: async page => {
      await openEvent(page, 'Planning')
      await dialog(page).getByLabel('Event title').fill('Planning and review')
      await button(dialog(page), 'Done').click()
      await page.getByRole('dialog', { name: 'Edit recurring event' }).waitFor()
    } },
  { name: 'calendar-series-delete', path: '/calendar', what: 'Which events of the series to delete',
    open: async page => {
      await openEvent(page, 'Planning')
      await button(dialog(page), 'Delete event').click()
      await page.getByRole('dialog', { name: 'Delete recurring event' }).waitFor()
    } },
  { name: 'calendar-delete', path: '/calendar', what: 'Delete an event?',
    open: async page => {
      await month(page)
      await openEvent(page, 'Zahnarzt')
      await button(dialog(page), 'Delete event').click()
      await page.getByText('Delete event?').waitFor()
    } },
  { name: 'calendar-menu', path: '/calendar', what: 'Menu of a calendar', open: page => button(page, 'Open Work actions').click() },
  { name: 'calendar-menu-default', path: '/calendar', what: 'Menu of the default calendar', open: page => button(page, 'Open Personal actions').click() },
  { name: 'calendar-menu-shared', path: '/calendar', what: 'Menu of a calendar that can only be read', open: page => button(page, 'Open Team holidays actions').click() },
  { name: 'calendar-rename', path: '/calendar', what: 'Rename a calendar',
    open: async page => {
      await openCalendarSidebar(page)
      await button(page, 'Open Work actions').click()
      await page.getByRole('menuitem', { name: 'Rename' }).click()
    },
    after: async page => {
      await page.keyboard.press('Escape')
      await closeCalendarSidebar(page)
    } },
  { name: 'calendar-add', path: '/calendar', what: 'Add a calendar',
    open: async page => {
      await openCalendarSidebar(page)
      await button(page, 'Add calendar').click()
      await page.getByPlaceholder('Calendar name').fill('Sport')
    },
    after: async page => {
      await page.getByPlaceholder('Calendar name').press('Escape')
      await closeCalendarSidebar(page)
    } },
  { name: 'calendar-hidden', path: '/calendar', what: 'A hidden calendar',
    open: async page => { await button(page, 'Hide Work').click() },
    after: page => button(page, 'Show Work').click() },
  { name: 'calendar-search', path: '/calendar', what: 'Search with results', open: search('Search events', 'l') },
  { name: 'calendar-search-none', path: '/calendar', what: 'Search without results', open: search('Search events', 'xyz') },

  // Tasks
  { name: 'tasks-list', path: '/tasks', what: 'Tasks' },
  { name: 'tasks-hover', pointer: true, path: '/tasks', what: 'Pointer on a task', open: page => task(page, 'Tax return').hover() },
  { name: 'tasks-focus', path: '/tasks', what: 'Keyboard focus on a check box',
    open: page => focusByKey(page, button(task(page, 'Tax return'), 'Mark complete')) },
  { name: 'tasks-quick-add', path: '/tasks', what: 'Quick add, typed, with the menu for the due date',
    open: async page => {
      await page.getByLabel('Add a task', { exact: true }).fill('Buy flowers')
      await button(main(page), 'Due').click()
      await page.getByRole('menu', { name: 'Due date' }).waitFor()
    } },
  { name: 'tasks-quick-add-due', path: '/tasks', what: 'Quick add with a due date',
    open: async page => {
      await page.getByLabel('Add a task', { exact: true }).fill('Buy flowers')
      await button(main(page), 'Due').click()
      await page.getByRole('menuitem', { name: 'Tomorrow' }).click()
    } },
  { name: 'tasks-quick-add-date', path: '/tasks', what: 'Quick add with a typed date',
    open: async page => {
      await page.getByLabel('Add a task', { exact: true }).fill('Buy flowers')
      await button(main(page), 'Due').click()
      await page.getByRole('menuitem', { name: 'Choose date…' }).click()
    } },
  { name: 'tasks-open', path: '/tasks', what: 'A task opened in the list',
    open: async page => { await task(page, 'Tax return').getByText('Tax return').click() } },
  { name: 'tasks-label-suggestions', path: '/tasks', what: 'Suggest a contact label while editing a task',
    open: async page => {
      const row = task(page, 'Tax return')
      await row.getByText('Tax return').click()
      await row.getByRole('textbox', { name: 'Task labels' }).focus()
      const list = row.getByRole('listbox', { name: 'Label suggestions' })
      await list.getByRole('option', { name: 'Friends', exact: true }).waitFor()
      if (await list.getByRole('option', { name: /^(Money|Zuhause)$/ }).count()) throw new Error('Already selected label')
    } },
  { name: 'tasks-label-color', path: '/tasks', what: 'Light custom color and dark text on the Money label',
    open: async page => {
      await task(page, 'Tax return').getByText('Tax return').click()
      const input = moneyColor(page)
      previousMoneyColor = await input.inputValue()
      await input.fill('#fef08a')
      const chip = input.locator('..')
      await page.waitForFunction(el => getComputedStyle(el).backgroundColor === "rgb(254, 240, 138)", await chip.elementHandle())
      const colors = await chip.evaluate(element => {
        const style = getComputedStyle(element)
        return [style.backgroundColor, style.color]
      })
      if (colors.join('/') !== 'rgb(254, 240, 138)/rgb(15, 23, 42)') throw new Error('Unexpected label colors')
    },
    after: page => moneyColor(page).fill(previousMoneyColor) },
  { name: 'tasks-priority', path: '/tasks', what: 'Menu for the priority',
    open: async page => {
      await task(page, 'Tax return').getByText('Tax return').click()
      await button(task(page, 'Tax return'), 'High').click()
    } },
  { name: 'tasks-new', path: '/tasks', what: 'New task', whole: true,
    open: page => button(main(page), 'New task').locator('visible=true').click() },
  { name: 'tasks-edit', path: '/tasks', what: 'Edit a task', whole: true,
    open: page => button(task(page, 'Tax return'), 'Edit task').click() },
  { name: 'tasks-move', path: '/tasks', what: 'Move Tax return from Personal to Work before saving',
    open: async page => {
      await button(task(page, 'Tax return'), 'Edit task').click()
      const work = button(dialog(page), 'Work')
      await work.click()
      if (await work.getAttribute('aria-pressed') !== 'true') throw new Error('Work not selected')
    } },
  { name: 'tasks-delete', path: '/tasks', what: 'Delete a task?', open: page => button(task(page, 'Tax return'), 'Delete task').click() },
  { name: 'tasks-search', path: '/tasks', what: 'Search with results', open: search('Search tasks', 'plan') },
  { name: 'tasks-search-none', path: '/tasks', what: 'Search without results', open: search('Search tasks', 'xyz') },
  { name: 'tasks-menu', path: '/tasks', what: 'Menu of a task list', open: page => button(page, 'Open Work actions').click() },
  { name: 'tasks-completed', path: '/tasks', what: 'Completed and cancelled tasks open', whole: true,
    open: async page => {
      await button(main(page), /^Completed/).click()
      await button(main(page), /^Cancelled/).click()
    },
    after: async page => {
      await button(main(page), /^Completed/).click()
      await button(main(page), /^Cancelled/).click()
      // The choice is saved a second later.
      await page.waitForTimeout(2500)
    } },

  // Contacts
  { name: 'contacts-list', path: '/contacts', what: 'Contacts, none selected' },
  { name: 'contacts-hover', pointer: true, path: '/contacts', what: 'Pointer on a contact', open: page => contact(page, 'Grace').hover() },
  { name: 'contacts-favorites', path: '/contacts', what: 'Favorites', open: page => button(main(page), 'Favorites').click() },
  { name: 'contacts-detail', path: '/contacts', what: 'A contact with a photo', whole: true, open: page => contact(page, 'Ada').click() },
  { name: 'contacts-detail-short', path: '/contacts', what: 'A contact without a photo', open: page => contact(page, 'Zoë').click() },
  { name: 'contacts-read-only', path: '/contacts', what: 'A contact that can only be read', open: page => contact(page, 'Front Desk').click() },
  { name: 'contacts-edit', path: '/contacts', what: 'Edit a contact', whole: true,
    open: async page => { await contact(page, 'Ada').click(); await button(page, 'Edit contact').click() } },
  { name: 'contacts-edit-structured', path: '/contacts', what: 'Additional name, address and department fields',
    open: async page => {
      await contact(page, 'Ada').click()
      await button(page, 'Edit contact').click()
      await addContactField(page, 'additional', 'Middle name', 'Augusta')
      await addContactField(page, 'poBox', 'PO box', '412')
      await addContactField(page, 'extended', 'Address line 2', 'Building B')
      await addContactField(page, 'department', 'Department', 'Design; Research')
      await addContactField(page, 'department', 'Department', 'Engines, East')
    }, after: page => removeContactFields(page, ['Department', 'Department', 'Address line 2', 'PO box', 'Middle name']) },
  { name: 'contacts-edit-more', path: '/contacts', what: 'Group member and website',
    open: async page => {
      await contact(page, 'Choir').click()
      await button(page, 'Edit contact').click()
      await addContactField(page, 'member', 'Group member', 'mailto:ada@example.org')
      await addContactField(page, 'website', 'Website', 'https://example.org/choir', 'work')
    }, after: page => removeContactFields(page, ['Website', 'Group member']) },
  { name: 'contacts-new', path: '/contacts', what: 'New contact', whole: true,
    open: page => button(main(page), 'New contact').click() },
  { name: 'contacts-new-open', path: '/contacts', what: 'New contact with a row of each kind', whole: true,
    open: async page => {
      await button(main(page), 'New contact').click()
      for (const row of ['+ Add phone', '+ Add email', '+ Add address']) await button(dialog(page), row).click()
    } },
  { name: 'contacts-delete', path: '/contacts', what: 'Delete a contact?',
    open: async page => { await contact(page, 'Ada').click(); await button(page, 'Delete contact').click() } },
  { name: 'contacts-search', path: '/contacts', what: 'Search with results', open: search('Search contacts', 'gr') },
  { name: 'contacts-search-none', path: '/contacts', what: 'Search without results', open: search('Search contacts', 'xyz') },
  { name: 'contacts-menu', path: '/contacts', what: 'Menu of an address book', open: page => button(page, 'Open Personal actions').click() },

  // Notes
  { name: 'notes-list', path: '/notes', what: 'Notes, none open' },
  { name: 'notes-hover', pointer: true, path: '/notes', what: 'Pointer on a note', open: page => note(page, 'Grießnockerl').hover() },
  { name: 'notes-editor', path: '/notes', what: 'A note in the editor', whole: true,
    open: async page => { await openNote(page, 'Lisbon in December') } },
  { name: 'notes-preview', path: '/notes', what: 'The same note as formatted text', whole: true,
    open: async page => {
      await openNote(page, 'Lisbon in December')
      await button(main(page), 'Preview').click()
      await page.getByTestId('note-preview').getByRole('table').waitFor()
    } },
  { name: 'notes-empty-note', path: '/notes', what: 'A note without text', open: page => openNote(page, 'Empty page') },
  { name: 'notes-long-title', path: '/notes', what: 'A note with a long title', open: page => openNote(page, 'A long title') },
  { name: 'notes-new-menu', path: '/notes', what: 'Choose the notebook for a new note',
    open: page => main(page).getByRole('button', { name: /^Choose the notebook for a new note/ }).locator('visible=true').click() },
  { name: 'notes-notebook', path: '/notes', what: 'Only the notes of one notebook',
    open: page => sidebar(page).getByRole('button', { name: /^Work/ }).click() },
  { name: 'notes-filter', path: '/notes', what: 'Work and Personal Notes selected together',
    open: async page => {
      const expand = button(page, 'Expand sidebar')
      const collapsed = await expand.isVisible()
      if (collapsed) await expand.click()
      const books = sidebar(page)
      await books.getByRole('button', { name: /^Work/ }).click()
      await books.getByRole('button', { name: /^Personal Notes/ }).click({ modifiers: ['Control'] })
      for (const name of [/^Work/, /^Personal Notes/]) await books.getByRole('button', { name, pressed: true }).waitFor()
      if (collapsed) await button(page, 'Collapse sidebar').click()
      await button(main(page), 'Clear notebook filter').waitFor()
    },
    after: page => button(main(page), 'Clear notebook filter').click() },
  { name: 'notes-actions', path: '/notes', what: 'Menu of a note',
    open: async page => { await openNote(page, 'Planning'); await button(main(page), 'Note actions').click() } },
  { name: 'notes-link', path: '/notes', what: 'Link contacts to a note',
    open: async page => {
      await openNote(page, 'Planning')
      await button(main(page), 'Note actions').click()
      await page.getByRole('menuitem', { name: /^Link contacts/ }).click()
    } },
  { name: 'notes-move', path: '/notes', what: 'Choose another notebook before moving Planning',
    open: async page => {
      await openNote(page, 'Planning')
      await button(main(page), 'Note actions').click()
      await page.getByRole('menuitem', { name: /^Move\b/ }).click()
      const picker = main(page).getByRole('combobox', { name: 'Notebook', exact: true })
      await picker.selectOption({ label: 'Personal Notes' })
      await button(main(page), 'Move').waitFor()
    } },
  { name: 'notes-delete', path: '/notes', what: 'Delete a note?',
    open: async page => {
      await openNote(page, 'Planning')
      await button(main(page), 'Note actions').click()
      await page.getByRole('menuitem', { name: /^Delete note/ }).click()
    } },
  { name: 'notes-search', path: '/notes', what: 'Search with results', open: search('Search notes', 'plan') },
  { name: 'notes-search-none', path: '/notes', what: 'Search without results', open: search('Search notes', 'xyz') },
  { name: 'notes-menu', path: '/notes', what: 'Menu of a notebook', open: page => button(page, 'Open Work actions').click() },

  // Settings
  ...settings,
  { name: 'settings-sharing-all', path: '/settings/sharing', what: 'Sharing with the ones that are not shared', whole: true,
    open: page => button(main(page), /^Not shared/).click() },
  { name: 'settings-sharing-new', path: '/settings/sharing', what: 'Share something', open: page => button(main(page), 'Share').click() },
  { name: 'settings-sharing-one', path: '/settings/sharing', what: 'A calendar someone shares with this account',
    open: page => main(page).getByRole('button', { name: /Team holidays/ }).click() },

  // Around the pages
  { name: 'shell-hover-navigation', pointer: true, path: '/calendar', what: 'Pointer on a page in the sidebar',
    open: page => sidebar(page).getByRole('link', { name: 'Contacts' }).hover() },
  { name: 'shell-focus-navigation', path: '/calendar', what: 'Keyboard focus on a page in the sidebar',
    open: page => focusByKey(page, sidebar(page).getByRole('link', { name: 'Contacts' })) },
  ...['calendar', 'tasks', 'contacts', 'notes'].map(page => ({
    name: `shell-collapsed-${page}`, path: `/${page}`, what: `Sidebar collapsed, ${page}`,
    open: async page => { await button(page, 'Collapse sidebar').click(); await page.waitForTimeout(400) },
    after: page => button(page, 'Expand sidebar').click(),
  })),
  { name: 'shell-collapsed-hover', pointer: true, path: '/calendar', what: 'Sidebar collapsed, pointer on a page',
    open: async page => {
      await button(page, 'Collapse sidebar').click()
      await page.waitForTimeout(400)
      await sidebar(page).getByRole('link', { name: 'Contacts' }).hover()
    },
    after: page => button(page, 'Expand sidebar').click() },
  { name: 'shell-get-started', path: '/calendar', what: 'First steps in the sidebar, until the user closes them', whole: true,
    open: async page => {
      await page.evaluate(() => localStorage.removeItem('silentsuite-onboarding-checklist'))
      await page.reload()
      await page.getByText('Get started').waitFor()
    },
    after: page => button(page, 'Dismiss checklist').click() },

  // On a server of the user's own, every account has this page.
  { name: 'admin-page', path: '/admin', what: 'Admin', whole: true },

  // What the user can turn on under Extras. Tasks beside the week stay on, so they come last.
  { name: 'experimental-agenda', path: '/settings/extras', what: 'A view of the user as an agenda',
    open: async page => {
      await page.getByLabel('Custom calendar views').check()
      await page.getByLabel('View name').fill('Two weeks')
      await page.getByLabel('Number of days').fill('14')
      await button(page, 'Add view').click()
      await sidebar(page).getByRole('link', { name: 'Calendar', exact: true }).click()
      await main(page).getByRole('combobox', { name: 'Custom calendar views' }).locator('visible=true').selectOption({ label: 'Two weeks' })
    } },
  { name: 'experimental-views', path: '/settings/extras', what: 'Settings for the views of the user', whole: true,
    after: page => page.getByLabel('Custom calendar views').uncheck() },
  { name: 'experimental-planning', path: '/settings/extras', what: 'Tasks beside the week',
    open: async page => {
      await page.locator('#enable-planning').check()
      await sidebar(page).getByRole('link', { name: 'Calendar', exact: true }).click()
      await button(page, 'Show tasks sidebar').click()
    } },
  { name: 'experimental-planning-place', path: '/calendar', what: 'Place a task in the week',
    open: page => button(page, /^Place Send the offer/).click() },
  { name: 'experimental-planning-closed', path: '/calendar', what: 'The tasks beside the week closed',
    open: page => button(page, 'Hide tasks sidebar').click() },
  { name: 'experimental-planning-settings', path: '/settings/extras', what: 'Settings for the tasks beside the week', whole: true },
  // Dismissing the guide adds a resume link to the sidebar. Capture it last.
  ...[false, true].map(calendar => ({
    name: calendar ? 'settings-import-guide-calendar' : 'settings-import-guide',
    path: '/settings/import', what: calendar ? 'Import a calendar from a file' : 'Choose an import source',
    open: async page => {
      await button(page, 'Guide me through importing my data').click()
      await page.getByRole('heading', { name: 'Bring your data' }).waitFor()
      if (calendar) {
        await button(page, 'From a file').click()
        await page.getByRole('heading', { name: 'Import your calendar', exact: true }).waitFor()
        await button(page, 'Skip to contacts').waitFor()
      }
    },
    after: page => button(page, 'Not now').click(),
  })),
]
