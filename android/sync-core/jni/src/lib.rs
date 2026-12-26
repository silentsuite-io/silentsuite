// SPDX-License-Identifier: GPL-3.0-only

//! JNI adapter for `Listing::action`. It passes integers only: the caller has
//! already compared UIDs and revisions, so none of them cross the boundary.
//! The constants mirror RustSyncPolicy.java. `host` runs a whole sync.

#![deny(unsafe_code)]

mod host;

use silentsuite_sync_core::runner::Target;
use silentsuite_sync_core::{Action, Collection, Item, Listing, Local};
use std::collections::HashSet;
use std::ffi::c_void;
use std::panic::catch_unwind;

const REBUILD: i32 = 1;
const ITEM_BLOCKED: i32 = 1 << 1;
const OTHER_BLOCKED: i32 = 1 << 2;
const DELETED: i32 = 1 << 3;
const PENDING: i32 = 1 << 4;
const UPLOAD_ECHO: i32 = 1 << 5;
const CONTACT_CURRENT: i32 = 1 << 6;
const ALL_FLAGS: i32 = (1 << 7) - 1;

const SKIP: i32 = 0;
const KEEP_EDIT: i32 = 1;
const APPLY: i32 = 2;
const APPLY_MAY_REUSE: i32 = 3;
const BAD_ARGUMENT: i32 = -1;
const INTERNAL_ERROR: i32 = -2;

// Stand-ins that reproduce the caller's comparisons inside the core.
const UID: &str = "item";
const OTHER_UID: &str = "other";
const ETAG: &str = "listed";

/// `RustSyncPolicy.action(int, int)`. The environment and class are never used.
// The lint also covers exported symbol names, which JNI lookup needs.
#[allow(unsafe_code, non_snake_case)]
#[no_mangle]
pub extern "system" fn Java_io_silentsuite_sync_syncadapter_RustSyncPolicy_action(
    _env: *mut c_void,
    _class: *mut c_void,
    collection: i32,
    flags: i32,
) -> i32 {
    // Unwinding into the JVM would abort the process.
    catch_unwind(|| action_code(collection, flags)).unwrap_or(INTERNAL_ERROR)
}

/// `RustSync.start(int, boolean, long, long, boolean)`. Cursor 0 means none.
#[allow(unsafe_code, non_snake_case)]
#[no_mangle]
pub extern "system" fn Java_io_silentsuite_sync_syncadapter_RustSync_start(
    _env: *mut c_void,
    _this: *mut c_void,
    kind: i32,
    writable: u8,
    shared: i64,
    remote: i64,
    rebuild: u8,
) -> i64 {
    let target = match kind {
        0 => Target::Calendar,
        1 => Target::Tasks,
        2 => Target::AddressBook,
        _ => return 0,
    };
    catch_unwind(move || host::start(target, writable != 0, shared, remote, rebuild != 0))
        .unwrap_or(0)
}

/// `RustSync.block(long, long)`
#[allow(unsafe_code, non_snake_case)]
#[no_mangle]
pub extern "system" fn Java_io_silentsuite_sync_syncadapter_RustSync_block(
    _env: *mut c_void,
    _this: *mut c_void,
    handle: i64,
    uid: i64,
) {
    end_on_panic(handle, || host::block(handle, uid));
}

/// `RustSync.row(long, long, long, int)`
#[allow(unsafe_code, non_snake_case)]
#[no_mangle]
pub extern "system" fn Java_io_silentsuite_sync_syncadapter_RustSync_row(
    _env: *mut c_void,
    _this: *mut c_void,
    handle: i64,
    uid: i64,
    etag: i64,
    flags: i32,
) {
    end_on_panic(handle, || host::row(handle, uid, etag, flags));
}

/// `RustSync.next(long, long)`. Runs until the runner needs the caller again.
#[allow(unsafe_code, non_snake_case)]
#[no_mangle]
pub extern "system" fn Java_io_silentsuite_sync_syncadapter_RustSync_next(
    _env: *mut c_void,
    _this: *mut c_void,
    handle: i64,
    answer: i64,
) -> i64 {
    catch_unwind(|| host::next(handle, answer)).unwrap_or(-1)
}

/// `RustSync.close(long)`
#[allow(unsafe_code, non_snake_case)]
#[no_mangle]
pub extern "system" fn Java_io_silentsuite_sync_syncadapter_RustSync_close(
    _env: *mut c_void,
    _this: *mut c_void,
    handle: i64,
) {
    let _ = catch_unwind(|| host::close(handle));
}

/// These calls return nothing. A row that got lost on the way must not go unnoticed, so its run ends and the
/// next `next` answers "broken".
fn end_on_panic(handle: i64, call: impl FnOnce() + std::panic::UnwindSafe) {
    if catch_unwind(call).is_err() {
        let _ = catch_unwind(|| host::close(handle));
    }
}

fn action_code(collection: i32, flags: i32) -> i32 {
    let collection = match collection {
        0 => Collection::Calendar,
        1 => Collection::Tasks,
        2 => Collection::AddressBook { writable: true },
        3 => Collection::AddressBook { writable: false },
        _ => return BAD_ARGUMENT,
    };
    // Input the core documents as impossible: failed tasks, and a contact revision elsewhere.
    let impossible = match collection {
        Collection::Calendar => CONTACT_CURRENT,
        Collection::Tasks => CONTACT_CURRENT | ITEM_BLOCKED | OTHER_BLOCKED,
        Collection::AddressBook { .. } => 0,
    };
    if flags & (!ALL_FLAGS | impossible) != 0 {
        return BAD_ARGUMENT;
    }

    let has = |flag: i32| flags & flag != 0;
    let mut blocked = HashSet::new();
    if has(ITEM_BLOCKED) {
        blocked.insert(UID.to_owned());
    }
    if has(OTHER_BLOCKED) {
        blocked.insert(OTHER_UID.to_owned());
    }
    let item = Item {
        uid: UID,
        etag: ETAG,
        deleted: has(DELETED),
    };
    let local = Local {
        pending_upload_etag: has(UPLOAD_ECHO).then_some(ETAG),
        pending: has(PENDING),
        contact_etag: has(CONTACT_CURRENT).then_some(ETAG),
    };
    match Listing::new(collection, None, has(REBUILD), blocked).action(&item, local) {
        None => SKIP,
        Some(Action::KeepEdit) => KEEP_EDIT,
        Some(Action::Apply { may_reuse: false }) => APPLY,
        Some(Action::Apply { may_reuse: true }) => APPLY_MAY_REUSE,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_panic_while_a_row_is_taken_ends_the_run() {
        let handle = host::start(Target::Calendar, true, 0, 0, false);
        assert!(host::next(handle, 0) > 0);
        end_on_panic(handle, || panic!("test"));
        assert_eq!(host::next(handle, 0), -1);
    }
}
