//! The three kinds of things the core reads and changes. Each is in collections of its own type.

use serde::{Deserialize, Serialize};

use crate::contact::Contact;
use crate::event::Event;
use crate::task::Task;
use crate::types::CoreChange;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Kind {
    #[default]
    Event,
    Task,
    Contact,
}

impl Kind {
    pub(crate) const ALL: [Self; 3] = [Self::Event, Self::Task, Self::Contact];

    pub(crate) fn collection_type(self) -> &'static str {
        match self {
            Self::Event => "etebase.vevent",
            Self::Task => "etebase.vtodo",
            Self::Contact => "etebase.vcard",
        }
    }

    /// `None` for collections that are not for this app.
    pub(crate) fn of_type(name: &str) -> Option<Self> {
        let mut all = Self::ALL.into_iter();
        all.find(|kind| kind.collection_type() == name)
    }

    /// What the app is to read again after a change.
    pub(crate) fn changes(self) -> &'static [CoreChange] {
        match self {
            Self::Event => crate::EVENT_CHANGES,
            Self::Task => &[CoreChange::Tasks, CoreChange::Sync],
            Self::Contact => &[CoreChange::Contacts, CoreChange::Sync],
        }
    }
}

/// The content of an item.
pub(crate) enum Parsed {
    Event(Box<Event>),
    Task(Box<Task>),
    Contact(Box<Contact>),
}

impl Parsed {
    /// `None` for content that is not of this kind.
    pub(crate) fn read(kind: Kind, content: &str) -> Option<Self> {
        Some(match kind {
            Kind::Event => Self::Event(Box::new(Event::read(content)?)),
            Kind::Task => Self::Task(Box::new(Task::read(content)?)),
            Kind::Contact => Self::Contact(Box::new(Contact::read(content)?)),
        })
    }
}
