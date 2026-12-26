use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;

use adw::prelude::*;
use gtk::{accessible, gdk, glib};
use silentsuite_core::{
    CoreClient, CoreError, ServerChoice, SessionState, SignInStep, TwoFactorMethod,
};

use crate::model::message;

type Done = Box<dyn FnOnce(bool)>;

pub struct SignIn {
    pub root: adw::Clamp,
    client: Arc<CoreClient>,
    editor_session: Option<SessionState>,
    steps: gtk::Stack,
    own_server: adw::SwitchRow,
    server: adw::EntryRow,
    username: adw::EntryRow,
    password: adw::PasswordEntryRow,
    keep: adw::SwitchRow,
    recovery: adw::SwitchRow,
    code: adw::EntryRow,
    problem: gtk::Label,
    back: gtk::Button,
    submit: gtk::Button,
    needs_code: Cell<bool>,
    busy: Cell<bool>,
    done: RefCell<Option<Done>>,
}

impl SignIn {
    /// `session` is the one that ended, to sign in to again. `done` is called after that,
    /// and hears whether the user wanted to stay signed in but the keyring did not take the session.
    pub fn new(
        client: Arc<CoreClient>,
        session: Option<&SessionState>,
        editor_open: bool,
        done: impl FnOnce(bool) + 'static,
    ) -> Rc<Self> {
        let content = gtk::Box::builder()
            .orientation(gtk::Orientation::Vertical)
            .spacing(18)
            .valign(gtk::Align::Center)
            .margin_top(24)
            .margin_bottom(24)
            .margin_start(12)
            .margin_end(12)
            .build();
        let sign_in = Rc::new(Self {
            root: adw::Clamp::builder()
                .maximum_size(360)
                .child(&content)
                .build(),
            client,
            editor_session: session.filter(|_| editor_open).cloned(),
            steps: gtk::Stack::builder().vhomogeneous(false).build(),
            own_server: adw::SwitchRow::builder().title("Own Server").build(),
            server: adw::EntryRow::builder()
                .title("Address (https://)")
                .input_purpose(gtk::InputPurpose::Url)
                .visible(false)
                .build(),
            username: adw::EntryRow::builder().title("Email or Username").build(),
            password: adw::PasswordEntryRow::builder().title("Password").build(),
            keep: adw::SwitchRow::builder()
                .title("Keep Me Signed In")
                .active(true)
                .build(),
            recovery: adw::SwitchRow::builder().title("Recovery Code").build(),
            code: adw::EntryRow::builder().title("Code").build(),
            problem: problem_label(),
            back: gtk::Button::builder()
                .label("Back")
                .css_classes(["pill"])
                .visible(false)
                .build(),
            submit: gtk::Button::builder()
                .label("Sign In")
                .css_classes(["pill", "suggested-action"])
                .build(),
            needs_code: Cell::default(),
            busy: Cell::default(),
            done: RefCell::new(Some(Box::new(done))),
        });
        if let Some(SessionState::Ended {
            username,
            server_url,
            hosted,
        }) = session
        {
            sign_in.own_server.set_active(!hosted);
            sign_in.username.set_text(username);
            if !hosted {
                sign_in.server.set_text(server_url);
            }
        }

        content.append(&logo());
        let account = adw::PreferencesGroup::new();
        account.add(&sign_in.own_server);
        for row in [&sign_in.server, &sign_in.username] {
            account.add(row);
        }
        account.add(&sign_in.password);
        account.add(&sign_in.keep);
        let second = adw::PreferencesGroup::new();
        second.add(&sign_in.recovery);
        second.add(&sign_in.code);
        sign_in.steps.add_named(&account, Some("account"));
        sign_in.steps.add_named(&second, Some("code"));
        content.append(&sign_in.steps);
        content.append(&sign_in.problem);
        let buttons = gtk::Box::builder()
            .spacing(12)
            .halign(gtk::Align::Center)
            .build();
        buttons.append(&sign_in.back);
        buttons.append(&sign_in.submit);
        content.append(&buttons);
        sign_in.connect();
        sign_in.update();
        sign_in
    }

    pub fn focus(&self) {
        if self.needs_code.get() {
            self.code.grab_focus();
        } else if self.username.text().is_empty() {
            self.username.grab_focus();
        } else {
            self.password.grab_focus();
        }
    }

    fn connect(self: &Rc<Self>) {
        self.own_server.connect_active_notify(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| this.update()
        ));
        let entries: [&adw::EntryRow; 4] = [
            &self.server,
            &self.username,
            self.password.upcast_ref(),
            &self.code,
        ];
        for entry in entries {
            name_entry(entry);
            entry.connect_changed(glib::clone!(
                #[weak(rename_to = this)]
                self,
                move |_| this.update()
            ));
            entry.connect_entry_activated(glib::clone!(
                #[weak(rename_to = this)]
                self,
                move |_| this.start()
            ));
        }
        self.submit.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| this.start()
        ));
        self.back.connect_clicked(glib::clone!(
            #[weak(rename_to = this)]
            self,
            move |_| this.start_over()
        ));
    }

    fn is_complete(&self) -> bool {
        if self.needs_code.get() {
            return !self.code.text().is_empty();
        }
        let needs_address = self.own_server.is_active() && self.server.text().is_empty();
        !self.username.text().is_empty() && !self.password.text().is_empty() && !needs_address
    }

    fn update(&self) {
        let needs_code = self.needs_code.get();
        let busy = self.busy.get();
        self.steps
            .set_visible_child_name(if needs_code { "code" } else { "account" });
        self.steps.set_sensitive(!busy);
        self.server.set_visible(self.own_server.is_active());
        self.back.set_visible(needs_code);
        self.back.set_sensitive(!busy);
        self.submit.set_sensitive(!busy && self.is_complete());
    }

    fn show_problem(&self, problem: Option<&str>) {
        self.problem.set_label(problem.unwrap_or_default());
        self.problem.set_visible(problem.is_some());
    }

    fn start(self: &Rc<Self>) {
        if !self.busy.get() && self.is_complete() {
            glib::spawn_future_local(self.clone().submit());
        }
    }

    async fn submit(self: Rc<Self>) {
        // The open editor still holds this account's draft and calendar choices.
        if let Some(SessionState::Ended {
            username,
            server_url,
            hosted,
        }) = &self.editor_session
        {
            if self.username.text().as_str() != username.as_str()
                || self.own_server.is_active() == *hosted
                || (!*hosted && self.server.text().as_str() != server_url.as_str())
            {
                self.show_problem(Some(
                    "Use the same account and server to continue editing. Sign out first to switch accounts.",
                ));
                return;
            }
        }
        self.busy.set(true);
        self.show_problem(None);
        self.update();
        let result = if self.needs_code.get() {
            self.confirm().await.map(|()| SignInStep::Done)
        } else {
            self.sign_in().await
        };
        self.busy.set(false);
        match result {
            Ok(SignInStep::Done) => {
                self.code.set_text("");
                self.password.set_text("");
                let session = self.client.session_state().await;
                let is_stored = !matches!(
                    session,
                    Ok(SessionState::SignedIn {
                        remembered: false,
                        ..
                    })
                );
                if let Some(done) = self.done.take() {
                    done(self.keep.is_active() && !is_stored);
                }
            }
            Ok(SignInStep::TwoFactorNeeded) => {
                self.password.set_text("");
                self.needs_code.set(true);
            }
            Err(error) => {
                if error == CoreError::NoSignInWaiting {
                    self.start_over();
                }
                self.show_problem(Some(&message(&error)));
            }
        }
        self.update();
        self.focus();
    }

    async fn sign_in(&self) -> Result<SignInStep, CoreError> {
        let server = if self.own_server.is_active() {
            ServerChoice::SelfHosted {
                url: self.server.text().into(),
            }
        } else {
            ServerChoice::Hosted
        };
        let (username, password) = (self.username.text(), self.password.text());
        let keep = self.keep.is_active();
        self.client
            .sign_in(server, username.into(), password.into(), keep)
            .await
    }

    async fn confirm(&self) -> Result<(), CoreError> {
        let method = if self.recovery.is_active() {
            TwoFactorMethod::RecoveryCode
        } else {
            TwoFactorMethod::AuthenticatorCode
        };
        let code = self.code.text();
        self.client.confirm_two_factor(method, code.into()).await
    }

    fn start_over(&self) {
        self.needs_code.set(false);
        self.code.set_text("");
        self.password.set_text("");
        self.show_problem(None);
        self.update();
        self.focus();
    }
}

/// Screen readers get the row's title as the name of its field.
pub fn name_entry(row: &impl IsA<adw::EntryRow>) {
    let row = row.upcast_ref::<adw::EntryRow>();
    if let Some(text) = row.delegate().and_downcast::<gtk::Text>() {
        text.update_property(&[accessible::Property::Label(&row.title())]);
    }
}

fn problem_label() -> gtk::Label {
    gtk::Label::builder()
        .wrap(true)
        .justify(gtk::Justification::Center)
        .css_classes(["error"])
        .accessible_role(gtk::AccessibleRole::Alert)
        .visible(false)
        .build()
}

fn logo() -> gtk::Image {
    let icon = include_bytes!("../../../apps/web/public/icon-512.png");
    let icon = gdk::Texture::from_bytes(&glib::Bytes::from_static(icon)).expect("it is a picture");
    gtk::Image::builder()
        .paintable(&icon)
        .pixel_size(72)
        .css_classes(["logo"])
        .accessible_role(gtk::AccessibleRole::Presentation)
        .build()
}
