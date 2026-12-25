-- SPDX-License-Identifier: AGPL-3.0-only
-- Waits until the app shows its sign-in.
on run
	repeat 60 times
		try
			tell application "System Events"
				set shown to entire contents of window "SilentSuite Test" of (first process whose bundle identifier is "io.silentsuite.macos.test")
				repeat with element in shown
					if class of element is static text and value of element is "Test build. Use a test account." then return
				end repeat
			end tell
		end try
		delay 1
	end repeat
	error "No sign-in"
end run
