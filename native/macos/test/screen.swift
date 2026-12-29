// SPDX-License-Identifier: AGPL-3.0-only
// Gives GitHub's Mac a screen with room for the whole window, with one pixel for each point.
//   swift screen.swift &
import CoreGraphics
import Foundation

let options = [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary
let modes = CGDisplayCopyAllDisplayModes(CGMainDisplayID(), options) as? [CGDisplayMode] ?? []
let large = modes.filter { $0.pixelWidth == $0.width && $0.width >= 1300 && $0.height >= 950 }
guard let mode = large.min(by: { $0.width * $0.height < $1.width * $1.height }) else { fatalError("no such mode: \(modes)") }
guard CGDisplaySetDisplayMode(CGMainDisplayID(), mode, nil) == .success else { fatalError("the screen stays as it is") }
print("The screen has \(mode.width) x \(mode.height)")
fflush(stdout)
// It lasts as long as this process.
// The workflow stops this process on exit. The app suite can exceed an hour.
dispatchMain()
