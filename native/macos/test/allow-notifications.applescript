-- SPDX-License-Identifier: AGPL-3.0-only
-- Answers macOS's question whether an app may show notifications. Allow is not a button there but an
-- action of the notification, which the UI tests cannot reach.
on run
	tell application "System Events"
		if not (exists process "NotificationCenter") then return
		set tops to windows of process "NotificationCenter"
	end tell
	repeat with top in tops
		if allow(contents of top) then return "allowed"
	end repeat
end run

on allow(element)
	tell application "System Events"
		try
			repeat with act in actions of element
				if description of act is "Allow" then
					-- One of the tests looks at the time before the answer.
					delay 8
					perform act
					return true
				end if
			end repeat
		end try
		set children to {}
		try
			set children to UI elements of element
		end try
	end tell
	repeat with child in children
		if my allow(contents of child) then return true
	end repeat
	return false
end allow
