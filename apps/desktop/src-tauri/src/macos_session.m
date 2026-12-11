#import <AppKit/AppKit.h>
#include <CoreGraphics/CoreGraphics.h>
#include <stdbool.h>

void quotern_macos_observe_wake(void (*callback)(void)) {
    // The host installs this on the main thread for the lifetime of the app.
    static id observer;
    if (observer) return;
    NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
    observer = [workspace.notificationCenter addObserverForName:NSWorkspaceDidWakeNotification
                                                         object:workspace
                                                          queue:NSOperationQueue.mainQueue
                                                     usingBlock:^(__unused NSNotification *note) {
        callback();
    }];
}

bool quotern_macos_session_unlocked(void) {
    CFDictionaryRef session = CGSessionCopyCurrentDictionary();
    if (!session) return false;

    CFTypeRef onConsole = CFDictionaryGetValue(session, kCGSessionOnConsoleKey);
    CFTypeRef loggedIn = CFDictionaryGetValue(session, kCGSessionLoginDoneKey);
    // Quartz omits this screen-lock field in some unlocked sessions.
    CFTypeRef locked = CFDictionaryGetValue(session, CFSTR("CGSSessionScreenIsLocked"));
    bool unlocked = onConsole == kCFBooleanTrue && loggedIn == kCFBooleanTrue
        && (!locked || locked == kCFBooleanFalse);
    CFRelease(session);
    return unlocked;
}
