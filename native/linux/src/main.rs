//! The SilentSuite app for Linux. It draws what the core returns and holds no data of its own.

mod month;

use std::sync::Arc;

use adw::prelude::*;
use gtk::{gdk, glib};
use silentsuite_core::{ChangeListener, CivilDate, CoreChange, CoreClient};

use month::MonthView;

const APP_ID: &str = "io.silentsuite.SilentSuite";

fn main() -> glib::ExitCode {
    let app = adw::Application::builder().application_id(APP_ID).build();
    app.connect_startup(|_| load_style());
    app.connect_activate(activate);
    app.run()
}

fn activate(app: &adw::Application) {
    if let Some(window) = app.active_window() {
        window.present();
        return;
    }

    let now = glib::DateTime::now_local().expect("the clock is set");
    let today = CivilDate {
        year: now.year(),
        month: now.month(),
        day: now.day_of_month(),
    };
    let client = CoreClient::fake(today).expect("the core starts");
    let month = MonthView::new(client.clone(), today);
    month.refresh();

    let (sender, changes) = async_channel::unbounded();
    client.set_listener(Arc::new(Listener(sender)));
    glib::spawn_future_local(glib::clone!(
        #[strong]
        month,
        async move {
            while let Ok(change) = changes.recv().await {
                if change != CoreChange::Sync {
                    month.refresh();
                }
            }
        }
    ));

    let previous = gtk::Button::builder()
        .icon_name("go-previous-symbolic")
        .tooltip_text("Previous month")
        .build();
    let next = gtk::Button::builder()
        .icon_name("go-next-symbolic")
        .tooltip_text("Next month")
        .build();
    let back = gtk::Button::with_label("Today");
    previous.connect_clicked(glib::clone!(
        #[strong]
        month,
        move |_| month.move_by(-1)
    ));
    next.connect_clicked(glib::clone!(
        #[strong]
        month,
        move |_| month.move_by(1)
    ));
    back.connect_clicked(glib::clone!(
        #[strong]
        month,
        move |_| month.show_today()
    ));

    let header = adw::HeaderBar::builder()
        .title_widget(month.title())
        .build();
    header.pack_start(&previous);
    header.pack_start(&next);
    header.pack_start(&back);

    let content = adw::ToolbarView::builder().content(month.grid()).build();
    content.add_top_bar(&header);

    adw::ApplicationWindow::builder()
        .application(app)
        .title("SilentSuite")
        .default_width(1100)
        .default_height(760)
        .content(&content)
        .build()
        .present();
}

/// The core calls this on its own thread; the channel brings the change to the main loop.
struct Listener(async_channel::Sender<CoreChange>);

impl ChangeListener for Listener {
    fn changed(&self, change: CoreChange) {
        // It fails only when the window is gone.
        let _ = self.0.try_send(change);
    }
}

fn load_style() {
    let provider = gtk::CssProvider::new();
    provider.load_from_string(include_str!("style.css"));
    if let Some(display) = gdk::Display::default() {
        gtk::style_context_add_provider_for_display(
            &display,
            &provider,
            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    }
}
