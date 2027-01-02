#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

@interface TopPRunner : NSObject <NSApplicationDelegate, WKNavigationDelegate>
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) WKWebView *web;
@property(nonatomic, strong) NSURL *page;
@property(nonatomic, strong) NSURL *output;
@property(nonatomic, strong) NSMutableDictionary *report;
@property(nonatomic) NSSize size;
@property(nonatomic) BOOL finishing;
@end

@implementation TopPRunner
- (void)saveAndExit:(NSString *)failure {
    if (failure) {
        NSString *previous = self.report[@"error"];
        self.report[@"error"] = previous ? [NSString stringWithFormat:@"%@; %@", previous, failure] : failure;
        self.report[@"ok"] = @NO;
    }
    NSError *error = nil;
    NSData *json = [NSJSONSerialization dataWithJSONObject:self.report
        options:NSJSONWritingPrettyPrinted | NSJSONWritingSortedKeys error:&error];
    if (!json || ![json writeToURL:[self.output URLByAppendingPathExtension:@"json"]
                           options:NSDataWritingAtomic error:&error]) {
        NSLog(@"Cannot save %@ report: %@", self.output.lastPathComponent, error);
        exit(1);
    }
    BOOL ok = [self.report[@"ok"] boolValue];
    NSLog(@"%@ %@", self.output.lastPathComponent, ok ? @"passed" : self.report[@"error"]);
    exit(ok ? 0 : 1);
}

- (void)finish:(NSDictionary *)result {
    if (self.finishing) return;
    self.finishing = YES;
    self.report = [result mutableCopy];
    self.report[@"case"] = self.output.lastPathComponent;
    self.report[@"query"] = self.page.query;
    self.report[@"width"] = @(self.size.width);
    self.report[@"height"] = @(self.size.height);
    self.report[@"host"] = @"macOS WKWebView";
    self.report[@"system"] = NSProcessInfo.processInfo.operatingSystemVersionString;
    self.report[@"webkit"] = [[NSBundle bundleForClass:WKWebView.class]
        objectForInfoDictionaryKey:@"CFBundleVersion"] ?: @"unknown";

    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        [self saveAndExit:@"Snapshot timed out after 10 seconds"];
    });
    WKSnapshotConfiguration *snap = [WKSnapshotConfiguration new];
    snap.rect = self.web.bounds;
    snap.snapshotWidth = @(self.size.width);
    [self.web takeSnapshotWithConfiguration:snap completionHandler:^(NSImage *image, NSError *error) {
        NSData *tiff = image.TIFFRepresentation;
        if (error || !tiff) {
            [self saveAndExit:error.description ?: @"Empty WKWebView snapshot"];
            return;
        }
        NSBitmapImageRep *bitmap = [NSBitmapImageRep imageRepWithData:tiff];
        NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        if (!png || ![png writeToURL:[self.output URLByAppendingPathExtension:@"png"] atomically:YES]) {
            [self saveAndExit:@"Cannot save PNG snapshot"];
            return;
        }
        [self saveAndExit:nil];
    }];
}

- (void)fail:(NSString *)message {
    [self finish:@{@"ok": @NO, @"error": message}];
}

- (void)poll {
    if (self.finishing) return;
    [self.web evaluateJavaScript:@"[location.search.slice(1), innerWidth, innerHeight, window.__topPResult ?? null]"
        completionHandler:^(id value, NSError *error) {
            if (self.finishing) return;
            if (error || ![value isKindOfClass:NSArray.class] || [value count] != 4) {
                [self fail:error.description ?: @"Cannot read the probe result"];
                return;
            }
            NSArray *state = value;
            if (![state[0] isEqual:self.page.query] || ![state[1] isEqual:@(self.size.width)] ||
                ![state[2] isEqual:@(self.size.height)]) {
                [self fail:[NSString stringWithFormat:@"Unexpected query or viewport: %@ %@x%@",
                    state[0], state[1], state[2]]];
                return;
            }
            id result = state[3];
            if (result == NSNull.null) {
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC),
                    dispatch_get_main_queue(), ^{ [self poll]; });
                return;
            }
            if (![result isKindOfClass:NSDictionary.class] || ![NSJSONSerialization isValidJSONObject:result] ||
                ![result[@"ok"] isKindOfClass:NSNumber.class] ||
                CFGetTypeID((__bridge CFTypeRef)result[@"ok"]) != CFBooleanGetTypeID()) {
                [self fail:@"Invalid window.__topPResult"];
                return;
            }
            [self finish:result];
        }];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    NSRect frame = NSMakeRect(0, 0, self.size.width, self.size.height);
    self.window = [[NSWindow alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskBorderless
        backing:NSBackingStoreBuffered defer:NO];
    self.window.ignoresMouseEvents = YES;
    self.window.alphaValue = 0.01;
    self.window.hasShadow = NO;
    self.web = [[WKWebView alloc] initWithFrame:frame configuration:config];
    self.web.navigationDelegate = self;
    self.window.contentView = self.web;
    [self.window orderBack:nil];
    NSURL *directory = [NSURL fileURLWithPath:self.page.path.stringByDeletingLastPathComponent isDirectory:YES];
    [self.web loadFileURL:self.page allowingReadAccessToURL:directory];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 45 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        [self fail:@"Timed out waiting for window.__topPResult after 45 seconds"];
    });
}

- (void)webView:(WKWebView *)web decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))completion {
    NSURL *url = action.request.URL;
    BOOL allowed = url.isFileURL && [url.path.stringByStandardizingPath isEqual:self.page.path.stringByStandardizingPath];
    completion(allowed ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}
- (void)webView:(WKWebView *)web didFailNavigation:(WKNavigation *)nav withError:(NSError *)error {
    [self fail:error.description];
}
- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)nav withError:(NSError *)error {
    [self fail:error.description];
}
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)web {
    [self fail:@"Web content process exited"];
}
- (void)webView:(WKWebView *)web didFinishNavigation:(WKNavigation *)nav {
    [self poll];
}
@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 7) return 2;
        NSArray<NSString *> *args = NSProcessInfo.processInfo.arguments;
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        static TopPRunner *runner;
        runner = [TopPRunner new];
        NSURLComponents *page = [NSURLComponents componentsWithURL:[NSURL fileURLWithPath:args[1]]
            resolvingAgainstBaseURL:NO];
        page.query = args[4];
        runner.page = page.URL;
        runner.output = [[NSURL fileURLWithPath:args[2] isDirectory:YES] URLByAppendingPathComponent:args[3]];
        runner.size = NSMakeSize(args[5].integerValue, args[6].integerValue);
        app.delegate = runner;
        [app run];
    }
    return 1;
}
