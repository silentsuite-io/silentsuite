// SPDX-License-Identifier: AGPL-3.0-only
// A made-up display with twice the pixels, because GitHub's machines have none. Private interface of macOS, for
// the trial only. It lasts as long as this process.
#import <AppKit/AppKit.h>

@interface NSObject (VirtualDisplay)
- (instancetype)initWithDescriptor:(id)descriptor;
- (instancetype)initWithWidth:(unsigned)width height:(unsigned)height refreshRate:(double)rate;
- (BOOL)applySettings:(id)settings;
@end

int main(int count, char **arguments) {
    @autoreleasepool {
        id descriptor = [NSClassFromString(@"CGVirtualDisplayDescriptor") new];
        [descriptor setValue:@"Trial" forKey:@"name"];
        [descriptor setValue:@2880 forKey:@"maxPixelsWide"];
        [descriptor setValue:@1920 forKey:@"maxPixelsHigh"];
        [descriptor setValue:[NSValue valueWithSize:NSMakeSize(330, 220)] forKey:@"sizeInMillimeters"];
        [descriptor setValue:@1 forKey:@"serialNum"];
        [descriptor setValue:@1 forKey:@"productID"];
        [descriptor setValue:@1 forKey:@"vendorID"];
        [descriptor setValue:dispatch_get_main_queue() forKey:@"queue"];
        id display = [[NSClassFromString(@"CGVirtualDisplay") alloc] initWithDescriptor:descriptor];
        id settings = [NSClassFromString(@"CGVirtualDisplaySettings") new];
        [settings setValue:@1 forKey:@"hiDPI"];
        id mode = [[NSClassFromString(@"CGVirtualDisplayMode") alloc] initWithWidth:1440 height:960 refreshRate:60];
        [settings setValue:@[mode] forKey:@"modes"];
        BOOL taken = [display applySettings:settings];
        CGDirectDisplayID made = [[display valueForKey:@"displayID"] unsignedIntValue];
        printf("virtual display %u taken %d\n", made, taken);
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:2]];
        NSDictionary *all = @{(__bridge id)kCGDisplayShowDuplicateLowResolutionModes: @YES};
        for (id each in CFBridgingRelease(CGDisplayCopyAllDisplayModes(made, (__bridge CFDictionaryRef)all))) {
            CGDisplayModeRef found = (__bridge CGDisplayModeRef)each;
            size_t width = CGDisplayModeGetWidth(found), pixels = CGDisplayModeGetPixelWidth(found);
            printf("mode %zu wide, %zu pixels\n", width, pixels);
            if (width == 1440 && pixels == 2880) printf("set %d\n", CGDisplaySetDisplayMode(made, found, NULL));
        }
        CGDirectDisplayID old = CGMainDisplayID();
        CGDisplayConfigRef change;
        CGBeginDisplayConfiguration(&change);
        CGConfigureDisplayOrigin(change, made, 0, 0);
        CGConfigureDisplayOrigin(change, old, 1440, 0);
        printf("main display %d\n", CGCompleteDisplayConfiguration(change, kCGConfigureForAppOnly));
        fflush(stdout);
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:atof(arguments[1])]];
    }
    return 0;
}
