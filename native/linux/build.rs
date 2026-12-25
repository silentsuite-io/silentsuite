//! Packs the icons and the logo into one file that `look.rs` takes into the program.

use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=icons");
    println!("cargo:rerun-if-changed=../../apps/web/public/logo-shield.svg");
    let folder = std::env::var("OUT_DIR").expect("cargo sets it");
    let result = Command::new("glib-compile-resources")
        .args(["--sourcedir=icons", "--sourcedir=../../apps/web/public"])
        .arg(format!("--target={folder}/icons.gresource"))
        .arg("icons/icons.gresource.xml")
        .status();
    assert!(
        result.is_ok_and(|status| status.success()),
        "glib-compile-resources is missing or failed. It comes with the development files of GTK."
    );
}
