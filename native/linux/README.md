# SilentSuite for Linux

A GTK 4 and libadwaita app on the [desktop core](../core/README.md). It signs in to a server and
shows and changes its events, tasks and contacts. The session is kept in the desktop's keyring,
through the Secret Service. On a server only events work so far: the core cannot read tasks and
contacts there yet. It needs GTK 4.14 and libadwaita 1.5 or newer.

```sh
sudo apt install libgtk-4-dev libadwaita-1-dev libsecret-1-dev
../core/scripts/prepare-etebase.sh
cargo run --locked
```

`cargo run --locked -- --demo` shows a made-up account, where everything works in memory only.

`tests/ui.py` finds the controls on the accessibility bus and presses keys. `tests/run.mjs` starts
the repo's own sync server for it. `.github/workflows/native-linux.yml` shows how to run both.
