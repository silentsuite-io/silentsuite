//! What has to stay native code on macOS, called from Rust beside GTK's own loop.

#![allow(unused_unsafe)]

use block2::RcBlock;
use gtk::prelude::*;
use gtk::{gio, glib};
use objc2::runtime::Bool;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSStatusBar, NSVariableStatusItemLength};
use objc2_foundation::{NSError, NSString};
use objc2_service_management::SMAppService;
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotificationRequest,
    UNUserNotificationCenter,
};
use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};

const SERVICE: &str = "io.silentsuite.gtk-trial";

fn main() -> glib::ExitCode {
    let app = gtk::Application::builder()
        .application_id("io.silentsuite.GtkTrial")
        .flags(gio::ApplicationFlags::NON_UNIQUE)
        .build();
    app.connect_activate(|app| {
        let window = gtk::ApplicationWindow::builder()
            .application(app)
            .title("GTK Trial")
            .default_width(400)
            .default_height(200)
            .child(&gtk::Label::new(Some("GTK Trial")))
            .build();
        window.present();
        keychain();
        status_item();
        login_item();
        notification();
    });
    app.run_with_args::<&str>(&[])
}

fn keychain() {
    let stored = set_generic_password(SERVICE, "trial", b"made-up");
    let read = get_generic_password(SERVICE, "trial").map(|secret| secret == b"made-up");
    let deleted = delete_generic_password(SERVICE, "trial");
    eprintln!("trial: keychain stored {stored:?}, read back {read:?}, deleted {deleted:?}");
}

fn status_item() {
    let mtm = MainThreadMarker::new().expect("GTK runs on the main thread");
    let item = unsafe {
        NSStatusBar::systemStatusBar().statusItemWithLength(NSVariableStatusItemLength)
    };
    let button = unsafe { item.button(mtm) };
    if let Some(button) = &button {
        unsafe { button.setTitle(&NSString::from_str("GTK Trial")) };
    }
    eprintln!("trial: status item with a button {}", button.is_some());
    // It goes with the last reference.
    std::mem::forget(item);
}

fn login_item() {
    let service = unsafe { SMAppService::mainAppService() };
    let status = || unsafe { service.status() }.0;
    let before = status();
    let on = unsafe { service.registerAndReturnError() }.map_err(|error| error.to_string());
    let after = status();
    let off = unsafe { service.unregisterAndReturnError() }.map_err(|error| error.to_string());
    eprintln!("trial: login item {before} -> {on:?} {after} -> {off:?} {}", status());
}

fn notification() {
    let answered = RcBlock::new(|is_allowed: Bool, _: *mut NSError| {
        eprintln!("trial: notifications allowed {}", is_allowed.as_bool());
        // It comes on another thread. GTK's loop is told in the usual way.
        glib::MainContext::default().invoke(show);
    });
    unsafe {
        UNUserNotificationCenter::currentNotificationCenter()
            .requestAuthorizationWithOptions_completionHandler(
                UNAuthorizationOptions::Alert,
                &answered,
            );
    }
}

fn show() {
    unsafe {
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str("From Rust"));
        content.setBody(&NSString::from_str("A reminder beside GTK"));
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str("trial"),
            &content,
            None,
        );
        let taken = RcBlock::new(|error: *mut NSError| {
            eprintln!("trial: notification taken {}", error.is_null());
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .addNotificationRequest_withCompletionHandler(&request, Some(&taken));
    }
}
