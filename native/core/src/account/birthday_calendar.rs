//! An active marker alone is not consent to publish contact data into a calendar.
//! The account must administer it alone. Do not infer this from the offline copy.
use super::*;

impl RealAccount {
    pub(crate) fn birthday_status(&mut self, session: &SessionState) -> Result<bool> {
        let SessionState::SignedIn { username, hosted, .. } = session else {
            return Err(CoreError::NotSignedIn);
        };
        if *hosted && !lock(&self.view).premium {
            return Err(CoreError::AccessUnconfirmed);
        }
        self.sharing_read(session, |open| {
            let mut active = false;
            for calendar in open.birthday_inventory()?.values() {
                let content = contained(|| calendar.content().ok())
                    .flatten()
                    .ok_or(Failure::Other)?;
                if read_marker(&content) == Some(Birthdays::Active)
                    && calendar.access_level() == CollectionAccessLevel::Admin
                    && open.other_members(calendar, username)?.is_empty()
                {
                    // A partial listing of a later calendar still makes this check inconclusive.
                    active = true;
                }
            }
            Ok(active)
        })
    }
}

impl Open {
    fn birthday_inventory(&self) -> Attempt<BTreeMap<String, Collection>> {
        let manager = self.account.collection_manager().map_err(|e| self.failure(&e))?;
        let mut token: Option<String> = None;
        let mut seen = HashSet::new();
        let mut current = BTreeMap::new();
        for _ in 0..MOST_COLLECTION_PAGES {
            let options = FetchOptions::new().stoken(token.as_deref());
            let page = manager
                .list(Kind::Event.collection_type(), Some(&options))
                .map_err(|e| self.failure(&e))?;
            self.admit(page.data())?;
            for root in page.data() {
                if root.is_deleted() {
                    current.remove(root.uid());
                } else {
                    current.insert(root.uid().to_owned(), root.clone());
                }
            }
            for removed in page.removed_memberships().into_iter().flatten() {
                current.remove(removed.uid());
            }
            if page.done() {
                return Ok(current);
            }
            export::advance(&mut token, page.stoken(), &mut seen)?;
        }
        Err(Failure::Other)
    }
}
