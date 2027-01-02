// SPDX-License-Identifier: AGPL-3.0-only
namespace SilentSuite;

// A page that the sidebar goes to, with what its lists are called.
internal sealed record Place(string Title, string Symbol, string Lists = "", string List = "", string Add = "")
{
    public static readonly Place Calendar = new("Calendar", "calendar-days", "Calendars", "calendar", "calendar-plus");
    public static readonly Place Tasks = new("Tasks", "square-check-big", "Task Lists", "task list", "list-plus");
    public static readonly Place Notes = new("Notes", "sticky-note", "Notebooks", "notebook", "folder-plus");
    public static readonly Place Contacts = new("Contacts", "users", "Address Books", "address book", "book-plus");
    public static readonly Place Admin = new("Admin", "shield");
    public static readonly Place Settings = new("Settings", "settings");
}
