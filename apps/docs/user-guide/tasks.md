# How to Manage Your Tasks

Your tasks are end-to-end encrypted by default. If you use [External sharing](./external-sharing.md) to give an outside app access, the server keeps a readable copy of that task list.

In the web app your tasks are at [app.silentsuite.io/tasks](https://app.silentsuite.io/tasks). Title, due date, priority and notes are all encrypted on your device before sync.

## Task Lists

Tasks are organized into task lists (also called collections). You can create multiple lists to separate work, personal, and other categories. Each list syncs independently across your devices.

Click the three dots beside the list name and choose **Rename** or **Change color**.

## Create a Task

1. Open the Tasks view.
2. Tap or click **New task**.
3. Enter the task details: title, due date, priority (low, medium, high or urgent), and notes. Once a due date is set you can add a time, and a reminder for that time.
4. Save. The task is encrypted on your device and synced.

## Complete a Task

1. Tap or click the checkbox next to the task.
2. The completion status syncs across all your devices.

Click the checkbox again to reopen the task.

## Edit a Task

1. Click the task. It opens in the list.
2. Make your changes. They save by themselves and sync encrypted.

For every field, such as the list or a reminder, click the pencil beside the task. The editor has its own **Save** button.

## Move a Task to Another List

1. Click the pencil beside the task to open the editor.
2. Select another list.
3. Save.

The task keeps its details, including a repeat rule or a reminder set in another app. In a shared list, everyone with access to that list can then see it.

- You need a connection. Read-only lists, and lists paused on the Free plan, are not offered.
- The web app saves the task in the new list first and then deletes the original, so other devices see one task appear as another is deleted. If the original changed on another device, it stays where it is.
- If a message says the move is not confirmed, the task may be in both lists. Check after the next sync before you move it again.
- Subtasks and tasks with subtasks, made in an app such as Tasks.org, can't be moved, because that would separate them.

## Delete a Task

1. Open the task.
2. Select delete and confirm.
3. The deletion syncs across all your devices.

## Plan Time for a Task (Experimental)

Planning view is experimental and off by default. It lets you block time in your calendar for a task while the task keeps its due date. It works in the web app's week view on a larger screen. You don't need Premium for it.

### Turn On Planning View

Go to **Settings → Extras** and turn on **Planning view**. Two more choices appear:

- **Event length**: how long the new event lasts. It is 30 minutes unless you change it.
- **When a task is added to the calendar**: **Keep it open and add the label "Scheduled"** (the default), **Mark it completed** or **Delete the task**.

These settings are saved for your account in this browser only. They don't sync to your other devices.

![The Planning view card in Settings, turned on, with Event length set to 30 minutes and tasks kept open with the label "Scheduled"](/screenshots/plan-task-settings.png)

### Example: Due Friday, Worked On Earlier

With the default settings:

1. In **Tasks**, type "Draft the workshop agenda" in **Add a task**. Select **Due**, then **Choose date…**, enter Friday's date and press Enter.

   ![The Add a task field with the title "Draft the workshop agenda" and Friday's date](/screenshots/plan-task-add.png)

2. In **Calendar**, switch to **Week** and select **Tasks** at the right edge to open the tasks sidebar.
3. Drag the task to Wednesday at 10:00. SilentSuite adds an event with the task's title to the calendar chosen under **Add events to**.

   You can also select **Place** next to the task. Then click a time slot, or enter a date and start time and select **Add**, which works from the keyboard too. The duration and calendar you set there apply to this one event.

   <img src="/screenshots/plan-task-place.png" alt="The tasks sidebar with the Place form filled in for Wednesday at 10:00" width="288" height="380">

   A note in the sidebar says where the task went and when it is due.

   [![The new event on Wednesday at 10:00, and the note "Added Wed 10:00–10:30 to Work. Task still open, due Fri."](/screenshots/plan-task-placed.png)](/screenshots/plan-task-placed.png)

4. Drag the event to Thursday at 12:00. Moving the event doesn't change the task.

   [![The event moved to Thursday at 12:00](/screenshots/plan-task-moved.png)](/screenshots/plan-task-moved.png)

5. Back in **Tasks**, the task is still open, labelled "Scheduled", and due Friday. Mark it complete. It moves to **Completed** and keeps its Friday due date, and the Thursday event stays in your calendar.

   ![The task under Completed on Thursday, labelled "Scheduled" and still due tomorrow](/screenshots/plan-task-completed.png)

### Good to Know

- The event is a separate item. It copies the task's title, notes, link, location and labels. Changing or deleting the event later doesn't change the task, and the other way round.
- The sidebar hides tasks labelled "Scheduled". Select **Show scheduled tasks** in the note that appears after you place a task, or tick **Show tasks labelled "Scheduled"**, to see them.
- Only open tasks can be planned. Repeating tasks and tasks in read-only lists can't be planned yet.
- The task is changed only after the server has saved the event. If you are offline, the event is saved for later and the task is left as it is.

## Import

[Settings → Import](https://app.silentsuite.io/settings/import) accepts `.ics` files with `VTODO` entries and Todoist `.csv` exports. Your browser parses the file and encrypts the imported items for sync.

Repeat rules, durations and deadlines in a Todoist file are not imported. Before you import, a notice says how many tasks lose a detail.

If you imported into the wrong place, use **Settings → Import → Clear or delete lists** to clear a task list's tasks or delete an extra task list and everything inside it.

## Export

**Settings → Export** offers:

- **Export Tasks**: saves all tasks as a single iCalendar `.ics` file with `VTODO` entries
- **Export All Data (.zip)**: saves calendars, contacts and tasks together, plus your notebooks as Markdown files when you have any ([Notes](./notes.md#export))

## Standards

Tasks use the VTODO standard (part of the iCalendar specification). SilentSuite supports [Tasks.org](./apps/tasks-org.md) on Android and documented desktop task clients via the [SilentSuite Bridge](./apps/dav-bridge.md), which serves each task list as its own task collection on `localhost:37358`.

## Limits

- A start date has no time field. Times and time zones (`TZID`) set in other apps or imported from `.ics` files are kept, also when you pick another day.
- A repeating task from another app keeps its form: you can change its due time if it has one, but not add or remove it.
- Several reminders on one task, or reminders tied to its start date, are kept but can only be changed in the app that set them.
- Reminders appear as browser notifications once you allow them, like [event reminders](./calendar.md).
- You can't create or see subtasks or dependencies in SilentSuite: each task list is flat. Links between tasks made in other apps are kept.
