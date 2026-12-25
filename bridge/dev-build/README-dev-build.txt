SilentSuite Bridge desktop - experimental development build
Commit: {{GIT_SHA}}

This is an experimental, unsigned development archive built by CI.
It is not a release. Don't use it with a real
account, and don't use it in place of the Bridge you already run.

SilentSuite Bridge desktop uses Qt and PySide6 under the GNU LGPL. The
licence texts and notices are in NOTICES. SOURCE.txt says where the matching
source comes from. RELINKING.txt explains how to swap in your own builds of
those libraries.

Qt's font code includes parts of FreeType.
This software is based in part on the work of the FreeType Team.
Portions of this software are copyright (c) 1996-2026 The FreeType
Project (https://freetype.org). All rights reserved.


What's in the archive
---------------------
Linux:
  silentsuite-bridge-desktop/silentsuite-bridge-desktop   the program
  silentsuite-bridge-desktop/_internal/                   bundled libraries and resources
Windows:
  SilentSuite Bridge\SilentSuite Bridge.exe               the program
  SilentSuite Bridge\_internal\                           bundled libraries and resources
macOS (the download is a disk image, .dmg):
  SilentSuite Bridge.app                                  the program with its libraries and resources
  Applications                                            a link to your Applications folder

Next to the program:
  NOTICES                  licence texts and third-party notices
  SOURCE.txt               how to get the matching source
  README-dev-build.txt     this file
  BUILD-INFO.json          build identity and per-file hashes

The program folder is left exactly as PyInstaller built it. The other files
sit beside it, not inside it.

The Windows installer puts the contents of the program folder and all of these
files into %LOCALAPPDATA%\Programs\SilentSuite Bridge. The Linux package puts
them into /opt/silentsuite-bridge. This file is called README.txt there. On a Mac you
copy the app out of the disk image yourself, so keep the image, or a copy of
these files, if you want the texts later.


Checking that you have the right build
--------------------------------------
There are two separate checks, and neither stands in for the other.

1. The archive file itself. A checksum for the downloaded archive should
   reach you separately, in the handoff for this build. That's the check
   that ties your download to the build. If you don't have one, you haven't
   done this check. This README doesn't contain a checksum.
2. The extracted files. BUILD-INFO.json records the commit and a hash for
   every file in the program folder. Check that the commit is {{GIT_SHA}}
   and that the file hashes match. This shows the folder matches what was
   built and tested. It can't prove the archive wasn't swapped, because
   BUILD-INFO.json travels inside the same archive.


How to test it without touching your working Bridge
---------------------------------------------------
1. Use a disposable VM or a separate OS user account.
2. Extract the archive into a new, empty folder. Don't extract it into
   /opt/silentsuite-bridge or %LOCALAPPDATA%\Programs, and don't overwrite
   anything that belongs to an installed Bridge.
3. Make a new, empty folder for test data and point SILENTSUITE_DATA_DIR at
   it. Never point it at your real Bridge data.
4. Pick a port nothing else uses and set it in SILENTSUITE_LISTEN_PORT. The
   default is 37358, which your normal Bridge probably uses, so choose a
   different one. The examples below use 47358; change it if that's taken.
5. Sign in only with a synthetic test account and made-up data.
6. The app has a start-at-login setting. Leave it off for this test, and
   don't add any other autostart or service entries.
7. Don't run it with --no-sandbox, and don't turn off OS security features
   to make it start. The app itself refuses to start if Qt WebEngine's
   sandbox is disabled or remote debugging is switched on.

Linux, from the folder you extracted into:

  mkdir -p "$HOME/ssb-test/data"
  SILENTSUITE_DATA_DIR="$HOME/ssb-test/data" SILENTSUITE_LISTEN_PORT=47358 \
    ./silentsuite-bridge-desktop/silentsuite-bridge-desktop

Windows (PowerShell), from the folder you extracted into:

  New-Item -ItemType Directory -Force "$env:TEMP\ssb-test\data" | Out-Null
  $env:SILENTSUITE_DATA_DIR = "$env:TEMP\ssb-test\data"
  $env:SILENTSUITE_LISTEN_PORT = "47358"
  & ".\SilentSuite Bridge\SilentSuite Bridge.exe"

macOS (Terminal), with the app in Applications (see "Opening it on a Mac"):

  mkdir -p "$HOME/ssb-test/data"
  SILENTSUITE_DATA_DIR="$HOME/ssb-test/data" SILENTSUITE_LISTEN_PORT=47358 \
    "/Applications/SilentSuite Bridge.app/Contents/MacOS/SilentSuite Bridge"

These examples do not change system-wide configuration.

If a "Move to the desktop app?" prompt appears, choose Cancel. It means the
app found a command-line Bridge's start-at-login entry or a busy port, and
your test isn't isolated. Choosing to move would turn off the command-line
Bridge's start-at-login entry.

With start at login off, closing the window stops the Bridge. The menu
action "Quit SilentSuite Bridge" always stops it. When you're done, delete
the extracted folder and the test data folder.


Opening it on a Mac
-------------------
You need a Mac with Apple silicon and macOS 14 or later. The app isn't signed with
an Apple developer certificate, and Apple hasn't checked (notarized) it. macOS
therefore blocks it the first time. If you want to run it anyway:

1. Open the disk image and drag SilentSuite Bridge onto Applications.
2. Open the app from Applications. macOS says it can't check it. Choose Done,
   not Move to Trash.
3. Open System Settings > Privacy & Security, scroll down to Security and
   choose Open Anyway next to SilentSuite Bridge. The button is there for about
   an hour after step 2.
4. Choose Open Anyway again and confirm with your password or Touch ID.

Do this only if you trust where the file came from. macOS remembers the choice for
this copy of the app and asks again for a new one. Leave Gatekeeper on. If macOS
says the app is damaged, the file has changed since the build: delete it.

To update, quit the app and replace it in Applications. To remove it, turn off
start at login in the app, quit it and move it to the Trash. Accounts and settings
stay in ~/Library/Application Support/silentsuite-bridge, or in the folder
SILENTSUITE_DATA_DIR names. An empty graphics cache folder stays in
~/Library/Caches/SilentSuite Bridge.


What has and hasn't been tested
-------------------------------
Tested automatically: CI runs the source tests and the frozen-bundle
startup tests at the build commit. The frozen tests build this spec and
launch the unchanged program with a synthetic data folder, home folder and
loopback port. Before upload, CI also checks the licence notices and source
list against this build, and replaces one Qt library in an extracted copy of
this archive with a rebuilt one (RELINKING.txt describes it). The archive is
uploaded only if all of that passes and the maintainer has approved
publishing this commit. These checks show the bundle builds and starts. They
aren't hands-on acceptance.

Not tested by hand yet:
- install, upgrade and uninstall; a clean machine; launch at login
- real clients and real accounts
- privacy behaviour of the packaged build, the visible window, native Quit,
  real stdio
- the later network-policy activation, restart, rollback and UI work, which
  isn't built yet

Platforms: the download is built for Linux x86_64, Windows x86_64 and Macs with
Apple silicon only. The Windows bundle relies on Windows' own C runtime files,
which the spec leaves out. Nobody has tested the macOS app by hand. CI starts
it on macOS 15 without the block described above, so that step isn't tested.
Don't read this build as a statement about which operating systems are supported.

The Windows download also holds an installer made from the same program folder.
It adds a Start menu entry and, if you leave the box ticked, starts the app when
you sign in. Remove it under Settings > Apps. It isn't signed, so Windows warns
before it runs.

The Linux download also holds a .deb package for Debian and Ubuntu made from the
same program folder. It adds a menu entry. Updating or removing it closes the
installed app. Open the app again after an update. If you turned on start at
login, turn it off before removing the package; otherwise an unused entry stays
in ~/.config/autostart. On systems with AppArmor 4 it
also installs a small profile, so the browser sandbox works fully. The package
isn't signed.

The macOS browser component (QtWebEngineCore) contains small excerpts of
Apple's configd, libmalloc and CF source. Their source code is available under
the Apple Public Source License 2.0: it is in the qtwebengine-everywhere-src
archive listed in SOURCE.txt, in the two folders named third_party/apple_apsl. The
licence text is in NOTICES/shared/qtwebengine-6.140.0/0692.
