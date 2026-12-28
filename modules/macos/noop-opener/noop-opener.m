#import <Cocoa/Cocoa.h>

@interface NoopDelegate : NSObject <NSApplicationDelegate>
@end

@implementation NoopDelegate
- (void)application:(NSApplication *)application openURLs:(NSArray<NSURL *> *)urls {
    (void)urls;
    [application terminate:nil];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    (void)notification;
    dispatch_async(dispatch_get_main_queue(), ^{
        [NSApp terminate:nil];
    });
}
@end

int main(int argc, const char *argv[]) {
    (void)argc;
    (void)argv;
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        NoopDelegate *delegate = [[NoopDelegate alloc] init];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
