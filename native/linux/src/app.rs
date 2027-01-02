//! What this build is. A release changes this file and nothing else.

/// Where the app names itself.
pub const NAME: &str = "SilentSuite Test";
/// Also names the data folder, the settings and the entry in the keyring. A test build has its own,
/// so that a release never opens its data.
pub const ID: &str = "io.silentsuite.SilentSuite.Test";
/// Under the logo where the user signs in.
pub const HINT: Option<&str> = Some("Test build. Use a test account.");

/// Packing says what the build was made from.
pub fn version() -> String {
    let number = env!("CARGO_PKG_VERSION");
    let commit = option_env!("SILENTSUITE_COMMIT");
    match commit.zip(option_env!("SILENTSUITE_DATE")) {
        Some((commit, date)) => format!("{number} ({commit}, {date})"),
        None => number.to_owned(),
    }
}
