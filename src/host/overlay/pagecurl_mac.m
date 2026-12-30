/*
 * deskdive-pagecurl (macOS): Translucent design-forward top-left page-curl overlay
 * with CGEventTap physical input swallowing (leaving synthetic events untouched
 * for DeskDive).
 *
 * Build (macOS with Xcode Command Line Tools):
 *   clang -O2 -Wall -Wextra -fobjc-arc -o deskdive-pagecurl src/host/overlay/pagecurl_mac.m \
 *     -framework Cocoa -framework CoreGraphics -framework CoreFoundation -lm
 *
 * Control protocol (line-delimited):
 *   stdin:  "show\n" | "hide\n" | "quit\n"  (EOF => immediate ungrab & exit)
 *   stdout: {"event":"ready","grabbed":N,"xtest_skipped":M,"no_grab":bool}
 *           {"event":"reclaim","reason":"click"|"double_escape"}
 *           {"event":"closed","reason":"quit"|"eof"|"timeout"|"signal"}
 *
 * Flags:
 *   --no-grab            Do not install/enable CGEventTap (visual preview only)
 *   --hidden             Start hidden until "show" is received on stdin
 *   --timeout <seconds>  Auto-close after N seconds with reason "timeout"
 *
 * Permissions:
 *   macOS requires Accessibility / Input Monitoring permission for CGEventTap
 *   to intercept physical mouse/keyboard events. Without it, the overlay still
 *   renders cleanly and emits "grabbed":0 in the ready event.
 */

#import <Cocoa/Cocoa.h>
#import <CoreFoundation/CoreFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

static const CGFloat kWinSize = 236.0;
static const double kBaseCurl = 112.0;
static const double kHoverCurl = 136.0;
static const double kDoubleEscMs = 450.0;
static const int64_t kEscapeKeyCode = 53; /* kVK_Escape */

static double now_ms(void) {
    return (double)CFAbsoluteTimeGetCurrent() * 1000.0;
}

static void emit_json(const char *line) {
    fputs(line, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

@interface PageCurlState : NSObject
@property(nonatomic, assign) CGImageRef previewImage;
@property(nonatomic, assign) double curl;
@property(nonatomic, assign) double curlVel;
@property(nonatomic, assign) double flash;
@property(nonatomic, assign) double hover;
@property(nonatomic, assign) BOOL isHovering;
@property(nonatomic, assign) double phase;
@property(nonatomic, assign) BOOL active;
@end

@implementation PageCurlState
@end

@interface PageCurlView : NSView
@property(nonatomic, strong) PageCurlState *state;
@end

@implementation PageCurlView

- (BOOL)isFlipped {
    /* Match top-left screen origin (+y downward) like Linux Cairo overlay. */
    return YES;
}

- (BOOL)isOpaque {
    return NO;
}

- (void)drawRect:(NSRect)dirtyRect {
    (void)dirtyRect;
    CGContextRef ctx = [[NSGraphicsContext currentContext] CGContext];
    if (!ctx) return;

    PageCurlState *st = self.state;
    double s = st ? st.curl : kBaseCurl;
    double h = st ? st.hover : 0.0;
    double f = st ? st.flash : 0.0;

    CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();

    /* Clear to fully transparent */
    CGContextClearRect(ctx, self.bounds);

    /* Fold line endpoints on top & left screen edges, with slight organic offset */
    CGFloat topX = (CGFloat)s;
    CGFloat leftY = (CGFloat)s;
    CGFloat belly = (CGFloat)(s * (0.065 + 0.025 * h + 0.015 * f));

    /* --------------------------------------------------------------------
     * 1) Revealed corner underneath the curl (frosted obsidian glass veil)
     * -------------------------------------------------------------------- */
    CGContextSaveGState(ctx);
    CGMutablePathRef underPath = CGPathCreateMutable();
    CGPathMoveToPoint(underPath, NULL, 0, 0);
    CGPathAddLineToPoint(underPath, NULL, topX, 0);
    CGPathAddCurveToPoint(underPath, NULL,
                          topX * 0.62 - belly * 0.35, leftY * 0.34 + belly * 0.35,
                          topX * 0.34 + belly * 0.35, leftY * 0.62 - belly * 0.35,
                          0, leftY);
    CGPathCloseSubpath(underPath);
    CGContextAddPath(ctx, underPath);
    CGContextClip(ctx);

    CGFloat underColors[12] = {
        0.10 + 0.16 * f, 0.13 + 0.24 * f, 0.22 + 0.26 * f, 0.72 + 0.12 * h,
        0.07,            0.09,            0.14,            0.56 + 0.10 * h,
        0.04,            0.05,            0.09,            0.40
    };
    CGFloat underLocs[3] = { 0.0, 0.55, 1.0 };
    CGGradientRef underGrad = CGGradientCreateWithColorComponents(rgb, underColors, underLocs, 3);
    CGPoint underCenter = CGPointMake((CGFloat)(s * 0.16), (CGFloat)(s * 0.16));
    CGContextDrawRadialGradient(ctx, underGrad,
                                underCenter, 4.0,
                                underCenter, (CGFloat)(s * 0.92),
                                kCGGradientDrawsBeforeStartLocation | kCGGradientDrawsAfterEndLocation);
    CGGradientRelease(underGrad);

    /* Subtle cool ambient glow inside the corner */
    CGFloat glowColors[8] = {
        0.45, 0.74, 1.0, 0.20 + 0.22 * h + 0.30 * f,
        0.45, 0.74, 1.0, 0.0
    };
    CGFloat glowLocs[2] = { 0.0, 1.0 };
    CGGradientRef glowGrad = CGGradientCreateWithColorComponents(rgb, glowColors, glowLocs, 2);
    CGContextDrawRadialGradient(ctx, glowGrad,
                                CGPointMake(0, 0), 2.0,
                                CGPointMake(0, 0), (CGFloat)(s * 0.78),
                                kCGGradientDrawsAfterEndLocation);
    CGGradientRelease(glowGrad);

    /* Crisp inner screen-edge hairline */
    CGContextSetLineWidth(ctx, 1.0);
    CGContextSetRGBStrokeColor(ctx, 0.75, 0.88, 1.0, 0.34 + 0.25 * h + 0.30 * f);
    CGContextBeginPath(ctx);
    CGContextMoveToPoint(ctx, 0.5, leftY - 2.0);
    CGContextAddLineToPoint(ctx, 0.5, 0.5);
    CGContextAddLineToPoint(ctx, topX - 2.0, 0.5);
    CGContextStrokePath(ctx);

    /* Minimalist takeover icon inside the revealed corner (pause / reclaim glyph) */
    CGFloat ix = (CGFloat)(s * 0.24);
    CGFloat iy = (CGFloat)(s * 0.24);
    CGFloat ir = (CGFloat)(11.0 + 1.5 * h);
    CGRect circleRect = CGRectMake(ix - ir, iy - ir, ir * 2.0, ir * 2.0);
    CGContextSetRGBFillColor(ctx, 1.0, 1.0, 1.0, 0.10 + 0.10 * h + 0.14 * f);
    CGContextFillEllipseInRect(ctx, circleRect);
    CGContextSetLineWidth(ctx, 1.0);
    CGContextSetRGBStrokeColor(ctx, 1.0, 1.0, 1.0, 0.42 + 0.32 * h + 0.24 * f);
    CGContextStrokeEllipseInRect(ctx, circleRect);

    /* Crisp pause bars (signifies "Agent driving — click to pause/reclaim") */
    CGContextSetRGBFillColor(ctx, 1.0, 1.0, 1.0, 0.82 + 0.16 * h);
    CGFloat bw = 2.6, bh = 8.4, bgap = 2.6;
    CGContextFillRect(ctx, CGRectMake(ix - bgap - bw / 2.0, iy - bh / 2.0, bw, bh));
    CGContextFillRect(ctx, CGRectMake(ix + bgap - bw / 2.0, iy - bh / 2.0, bw, bh));

    CGPathRelease(underPath);
    CGContextRestoreGState(ctx);

    /* --------------------------------------------------------------------
     * 2) Soft cast shadow onto the desktop outside the curled flap
     * -------------------------------------------------------------------- */
    CGContextSaveGState(ctx);
    CGFloat shSpread = (CGFloat)(22.0 + 10.0 * h + 6.0 * f);
    CGMutablePathRef shadowPath = CGPathCreateMutable();
    CGPathMoveToPoint(shadowPath, NULL, topX, 0);
    CGPathAddLineToPoint(shadowPath, NULL, topX + shSpread * 0.55, shSpread * 0.55);
    CGPathAddLineToPoint(shadowPath, NULL, shSpread * 0.55, leftY + shSpread * 0.55);
    CGPathAddLineToPoint(shadowPath, NULL, 0, leftY);
    CGPathCloseSubpath(shadowPath);
    CGContextAddPath(ctx, shadowPath);
    CGContextClip(ctx);

    CGFloat shColors[12] = {
        0.02, 0.04, 0.08, 0.36 + 0.10 * h,
        0.02, 0.04, 0.08, 0.14 + 0.04 * h,
        0.00, 0.00, 0.00, 0.0
    };
    CGFloat shLocs[3] = { 0.0, 0.45, 1.0 };
    CGGradientRef shGrad = CGGradientCreateWithColorComponents(rgb, shColors, shLocs, 3);
    CGContextDrawLinearGradient(ctx, shGrad,
                                CGPointMake((CGFloat)(s * 0.5), (CGFloat)(s * 0.5)),
                                CGPointMake((CGFloat)(s * 0.5) + shSpread * 0.68,
                                            (CGFloat)(s * 0.5) + shSpread * 0.68),
                                kCGGradientDrawsBeforeStartLocation | kCGGradientDrawsAfterEndLocation);
    CGGradientRelease(shGrad);
    CGPathRelease(shadowPath);
    CGContextRestoreGState(ctx);

    /* --------------------------------------------------------------------
     * 3) Curled-back translucent frosted acetate/paper flap (Bezier shape)
     * -------------------------------------------------------------------- */
    CGFloat tipX = (CGFloat)(s * (0.56 + 0.06 * h + 0.03 * f));
    CGFloat tipY = (CGFloat)(s * (0.56 + 0.06 * h + 0.03 * f));
    CGFloat curlLift = (CGFloat)(s * (0.045 + 0.02 * h));

    CGContextSaveGState(ctx);
    CGMutablePathRef flapPath = CGPathCreateMutable();
    CGPathMoveToPoint(flapPath, NULL, topX, 0);
    CGPathAddCurveToPoint(flapPath, NULL,
                          topX - (CGFloat)(s * 0.14), (CGFloat)(s * 0.24) - curlLift * 0.25,
                          tipX + (CGFloat)(s * 0.16), tipY - (CGFloat)(s * 0.14),
                          tipX, tipY);
    CGPathAddCurveToPoint(flapPath, NULL,
                          tipX - (CGFloat)(s * 0.14), tipY + (CGFloat)(s * 0.16),
                          (CGFloat)(s * 0.24) - curlLift * 0.25, leftY - (CGFloat)(s * 0.14),
                          0, leftY);
    CGPathAddCurveToPoint(flapPath, NULL,
                          topX * 0.34 + belly * 0.35, leftY * 0.62 - belly * 0.35,
                          topX * 0.62 - belly * 0.35, leftY * 0.34 + belly * 0.35,
                          topX, 0);
    CGPathCloseSubpath(flapPath);

    CGContextSaveGState(ctx);
    CGContextAddPath(ctx, flapPath);
    CGContextClip(ctx);

    CGFloat flapColors[16] = {
        0.58,            0.66,            0.80, 0.44 + 0.08 * h,            /* crease valley */
        0.92,            0.95,            1.00, 0.68 + 0.10 * h,            /* specular ridge */
        0.97,            0.98,            1.00, 0.56 + 0.10 * h,            /* translucent body */
        0.74 + 0.12 * f, 0.86 + 0.10 * f, 1.00, 0.42 + 0.14 * h + 0.20 * f  /* lifted glass tip */
    };
    CGFloat flapLocs[4] = { 0.0, 0.32, 0.68, 1.0 };
    CGGradientRef flapGrad = CGGradientCreateWithColorComponents(rgb, flapColors, flapLocs, 4);
    CGContextDrawLinearGradient(ctx, flapGrad,
                                CGPointMake((CGFloat)(s * 0.38), (CGFloat)(s * 0.38)),
                                CGPointMake(tipX + 4.0, tipY + 4.0),
                                kCGGradientDrawsBeforeStartLocation | kCGGradientDrawsAfterEndLocation);
    CGGradientRelease(flapGrad);
    CGContextRestoreGState(ctx);

    /* Crisp frosted glass rim stroke (reads on both dark & bright desktops) */
    CGContextAddPath(ctx, flapPath);
    CGContextSetLineWidth(ctx, 1.15);
    CGContextSetRGBStrokeColor(ctx, 0.95 - 0.12 * f, 0.97, 1.00, 0.64 + 0.24 * h + 0.16 * f);
    CGContextStrokePath(ctx);
    CGPathRelease(flapPath);

    /* Subtle diagonal cylinder sheen highlight */
    CGContextBeginPath(ctx);
    CGContextMoveToPoint(ctx, topX * 0.84, (CGFloat)(s * 0.06));
    CGContextAddCurveToPoint(ctx,
                             (CGFloat)(s * 0.58), (CGFloat)(s * 0.36),
                             (CGFloat)(s * 0.36), (CGFloat)(s * 0.58),
                             (CGFloat)(s * 0.06), leftY * 0.84);
    CGContextSetLineWidth(ctx, 1.4);
    CGContextSetRGBStrokeColor(ctx, 1.0, 1.0, 1.0, 0.36 + 0.20 * h + 0.22 * f);
    CGContextStrokePath(ctx);

    /* Tiny accent bead at the curl tip */
    CGFloat beadR = (CGFloat)(2.0 + 0.8 * h + 1.0 * f);
    CGFloat beadX = tipX - 3.5;
    CGFloat beadY = tipY - 3.5;
    CGContextSetRGBFillColor(ctx, 0.48, 0.78, 1.0, 0.55 + 0.30 * h + 0.30 * f);
    CGContextFillEllipseInRect(ctx, CGRectMake(beadX - beadR, beadY - beadR, beadR * 2.0, beadR * 2.0));

    CGContextRestoreGState(ctx);
    CGColorSpaceRelease(rgb);
}

@end

@interface PageCurlController : NSObject
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) PageCurlView *view;
@property(nonatomic, strong) PageCurlState *state;
@property(nonatomic, strong) NSTimer *animTimer;
@property(nonatomic, strong) NSTimer *timeoutTimer;
@property(nonatomic, assign) CFMachPortRef eventTap;
@property(nonatomic, assign) CFRunLoopSourceRef tapSource;
@property(nonatomic, assign) BOOL noGrab;
@property(nonatomic, assign) BOOL startHidden;
@property(nonatomic, assign) double timeoutSecs;
@property(nonatomic, assign) int grabbedCount;
@property(nonatomic, assign) int xtestSkipped;
@property(nonatomic, assign) double lastEscMs;
@property(nonatomic, assign) double lastNudgeMs;
@property(nonatomic, assign) double lastFrameMs;
@property(nonatomic, assign) BOOL exiting;
@property(nonatomic, assign) BOOL reclaimQueued;
@property(nonatomic, assign) CGFloat screenOriginX;
@property(nonatomic, assign) CGFloat screenTopY;

- (void)start;
- (void)setActive:(BOOL)active;
- (void)triggerNudge:(double)impulse;
- (void)reclaimWithReason:(const char *)reason;
- (void)closeWithReason:(const char *)reason;
- (BOOL)hitTriangleAtX:(double)rx y:(double)ry;
- (CGEventRef)handleTapEvent:(CGEventRef)event type:(CGEventType)type;
@end

static CGEventRef tap_callback(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *refcon) {
    (void)proxy;
    PageCurlController *controller = (__bridge PageCurlController *)refcon;
    if (!controller) return event;
    return [controller handleTapEvent:event type:type];
}

@implementation PageCurlController {
    dispatch_source_t _stdinSource;
    dispatch_source_t _sigIntSource;
    dispatch_source_t _sigTermSource;
    dispatch_source_t _sigHupSource;
    char _stdinBuf[512];
    size_t _stdinLen;
    BOOL _stdinOverflow;
    NSRunningApplication *_savedApp;
    CGWindowID _savedWindowID;
    CGRect _savedWindowBounds;
    NSWindow *_previewWindow;
    NSImageView *_previewView;
    double _lastMotionMs;
    double _lastPreviewMs;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _state = [[PageCurlState alloc] init];
        _state.curl = kBaseCurl * 0.65;
        _state.curlVel = 0.0;
        _state.flash = 0.0;
        _state.hover = 0.0;
        _state.isHovering = NO;
        _state.phase = 0.0;
        _state.active = NO;
        _stdinLen = 0;
        _stdinOverflow = NO;
        _lastFrameMs = now_ms();
    }
    return self;
}

- (void)dealloc {
    [self disableTap];
    if (_animTimer) [_animTimer invalidate];
    if (_timeoutTimer) [_timeoutTimer invalidate];
    if (_stdinSource) dispatch_source_cancel(_stdinSource);
    if (_sigIntSource) dispatch_source_cancel(_sigIntSource);
    if (_sigTermSource) dispatch_source_cancel(_sigTermSource);
    if (_sigHupSource) dispatch_source_cancel(_sigHupSource);
}

- (void)setupWindow {
    /* Use the primary display (screens.firstObject) so window origin matches CGMainDisplayID(). */
    NSScreen *screen = [[NSScreen screens] firstObject] ?: [NSScreen mainScreen];
    NSRect screenFrame = screen ? screen.frame : NSMakeRect(0, 0, 1440, 900);

    /* Quartz global coords have top-left origin on main display (y=0 at top). */
    CGRect cgMain = CGDisplayBounds(CGMainDisplayID());
    _screenOriginX = cgMain.origin.x;
    _screenTopY = cgMain.origin.y;

    CGFloat wx = screenFrame.origin.x;
    CGFloat wy = screenFrame.origin.y + screenFrame.size.height - kWinSize;
    NSRect winRect = NSMakeRect(wx, wy, kWinSize, kWinSize);

    _window = [[NSWindow alloc] initWithContentRect:winRect
                                          styleMask:NSWindowStyleMaskBorderless
                                            backing:NSBackingStoreBuffered
                                              defer:NO];
    [_window setOpaque:NO];
    [_window setBackgroundColor:[NSColor clearColor]];
    [_window setHasShadow:NO];
    [_window setLevel:NSScreenSaverWindowLevel];
    [_window setIgnoresMouseEvents:YES];
    [_window setSharingType:NSWindowSharingNone];
    [_window setCollectionBehavior:
        NSWindowCollectionBehaviorCanJoinAllSpaces |
        NSWindowCollectionBehaviorStationary |
        NSWindowCollectionBehaviorIgnoresCycle |
        NSWindowCollectionBehaviorFullScreenAuxiliary];
    [_window setReleasedWhenClosed:NO];

    _view = [[PageCurlView alloc] initWithFrame:NSMakeRect(0, 0, kWinSize, kWinSize)];
    _view.state = _state;
    [_window setContentView:_view];
}

- (BOOL)installTap {
    if (_noGrab) {
        _grabbedCount = 0;
        return YES;
    }
    if (_eventTap) {
        CGEventTapEnable(_eventTap, true);
        _grabbedCount = 1;
        return YES;
    }

    CGEventMask mask =
        CGEventMaskBit(kCGEventLeftMouseDown) |
        CGEventMaskBit(kCGEventLeftMouseUp) |
        CGEventMaskBit(kCGEventRightMouseDown) |
        CGEventMaskBit(kCGEventRightMouseUp) |
        CGEventMaskBit(kCGEventOtherMouseDown) |
        CGEventMaskBit(kCGEventOtherMouseUp) |
        CGEventMaskBit(kCGEventMouseMoved) |
        CGEventMaskBit(kCGEventLeftMouseDragged) |
        CGEventMaskBit(kCGEventRightMouseDragged) |
        CGEventMaskBit(kCGEventOtherMouseDragged) |
        CGEventMaskBit(kCGEventScrollWheel) |
        CGEventMaskBit(kCGEventKeyDown) |
        CGEventMaskBit(kCGEventKeyUp) |
        CGEventMaskBit(kCGEventFlagsChanged);

    _eventTap = CGEventTapCreate(
        kCGSessionEventTap,
        kCGHeadInsertEventTap,
        kCGEventTapOptionDefault,
        mask,
        tap_callback,
        (__bridge void *)self);

    if (!_eventTap) {
        fprintf(stderr, "deskdive-pagecurl: CGEventTapCreate failed (grant Accessibility / Input Monitoring)\n");
        _grabbedCount = 0;
        return NO;
    }

    _tapSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, _eventTap, 0);
    CFRunLoopAddSource(CFRunLoopGetMain(), _tapSource, kCFRunLoopCommonModes);
    CGEventTapEnable(_eventTap, true);
    _grabbedCount = 1;
    return YES;
}

- (void)disableTap {
    if (_eventTap) {
        CGEventTapEnable(_eventTap, false);
    }
    if (_tapSource) {
        CFRunLoopRemoveSource(CFRunLoopGetMain(), _tapSource, kCFRunLoopCommonModes);
        CFRelease(_tapSource);
        _tapSource = NULL;
    }
    if (_eventTap) {
        CFMachPortInvalidate(_eventTap);
        CFRelease(_eventTap);
        _eventTap = NULL;
    }
    _grabbedCount = 0;
}

- (void)startAnimTimer {
    if (_animTimer) return;
    _lastFrameMs = now_ms();
    _animTimer = [NSTimer timerWithTimeInterval:0.016
                                         target:self
                                       selector:@selector(onAnimTick:)
                                       userInfo:nil
                                        repeats:YES];
    [[NSRunLoop mainRunLoop] addTimer:_animTimer forMode:NSRunLoopCommonModes];
}

- (void)stopAnimTimer {
    if (_animTimer) {
        [_animTimer invalidate];
        _animTimer = nil;
    }
}

- (void)onAnimTick:(NSTimer *)timer {
    (void)timer;
    if (!_state.active) return;

    double now = now_ms();
    double dt = fmin(0.05, fmax(0.001, (now - _lastFrameMs) / 1000.0));
    _lastFrameMs = now;
    _state.phase += dt;

    double targetHover = _state.isHovering ? 1.0 : 0.0;
    _state.hover += (targetHover - _state.hover) * fmin(1.0, dt * 11.0);
    _state.flash = fmax(0.0, _state.flash - dt * 2.8);

    double breath = sin(_state.phase * 1.9) * 2.4;
    double targetCurl = (kBaseCurl + (kHoverCurl - kBaseCurl) * _state.hover) + breath;
    double accel = (targetCurl - _state.curl) * 180.0 - _state.curlVel * 16.0;
    _state.curlVel += accel * dt;
    _state.curl += _state.curlVel * dt;
    if (_state.curl < 48.0) _state.curl = 48.0;
    if (_state.curl > 168.0) _state.curl = 168.0;

    if (_state.isHovering && (now - _lastMotionMs) > 1200.0) {
        _state.isHovering = NO;
    }
    if (_state.isHovering && _state.hover > 0.04 && _savedWindowID != kCGNullWindowID) {
        if (!_state.previewImage || (now - _lastPreviewMs) >= 120.0) {
            _lastPreviewMs = now;
            CGImageRef img = CGWindowListCreateImage(
                CGRectNull,
                kCGWindowListOptionIncludingWindow,
                _savedWindowID,
                kCGWindowImageBoundsIgnoreFraming | kCGWindowImageNominalResolution);
            if (img) {
                if (_state.previewImage) CGImageRelease(_state.previewImage);
                _state.previewImage = img;
                [self updatePreviewWindowWithImage:img];
            }
        }
        if (_previewWindow) {
            [_previewWindow setAlphaValue:(CGFloat)fmin(0.90, _state.hover * 0.90)];
            if (![_previewWindow isVisible]) {
                [_previewWindow orderFrontRegardless];
                [_window orderFrontRegardless];
            }
        }
    } else if (_previewWindow && [_previewWindow isVisible] && _state.hover < 0.05) {
        [_previewWindow orderOut:nil];
    }
    [_view setNeedsDisplay:YES];
}

- (void)updatePreviewWindowWithImage:(CGImageRef)img {
    if (!img) return;
    NSScreen *mainScreen = [NSScreen mainScreen];
    CGFloat screenH = mainScreen ? mainScreen.frame.size.height : 1080.0;
    CGRect b = _savedWindowBounds;
    if (b.size.width <= 0 || b.size.height <= 0) return;
    NSRect frame = NSMakeRect(b.origin.x, screenH - b.origin.y - b.size.height, b.size.width, b.size.height);
    if (!_previewWindow) {
        _previewWindow = [[NSWindow alloc] initWithContentRect:frame
                                                     styleMask:NSWindowStyleMaskBorderless
                                                       backing:NSBackingStoreBuffered
                                                         defer:NO];
        [_previewWindow setOpaque:NO];
        [_previewWindow setBackgroundColor:[NSColor clearColor]];
        [_previewWindow setHasShadow:YES];
        [_previewWindow setLevel:NSScreenSaverWindowLevel - 1];
        [_previewWindow setIgnoresMouseEvents:YES];
        [_previewWindow setSharingType:NSWindowSharingNone];
        [_previewWindow setCollectionBehavior:
            NSWindowCollectionBehaviorCanJoinAllSpaces |
            NSWindowCollectionBehaviorStationary |
            NSWindowCollectionBehaviorIgnoresCycle |
            NSWindowCollectionBehaviorFullScreenAuxiliary];
        _previewView = [[NSImageView alloc] initWithFrame:NSMakeRect(0, 0, frame.size.width, frame.size.height)];
        [_previewView setImageScaling:NSImageScaleAxesIndependently];
        [_previewView setWantsLayer:YES];
        _previewView.layer.borderWidth = 2.0;
        _previewView.layer.borderColor = [[NSColor colorWithRed:0.48 green:0.78 blue:1.0 alpha:0.72] CGColor];
        [_previewWindow setContentView:_previewView];
    } else {
        [_previewWindow setFrame:frame display:NO];
        [_previewView setFrame:NSMakeRect(0, 0, frame.size.width, frame.size.height)];
    }
    NSImage *nsImg = [[NSImage alloc] initWithCGImage:img size:frame.size];
    [_previewView setImage:nsImg];
}

- (void)triggerNudge:(double)impulse {
    double t = now_ms();
    if (t - _lastNudgeMs < 55.0) return;
    _lastNudgeMs = t;
    _state.curlVel += impulse;
    _state.flash = fmin(1.0, _state.flash + 0.78);
}

- (BOOL)hitTriangleAtX:(double)rx y:(double)ry {
    if (rx < 0 || ry < 0) return NO;
    double reach = _state.curl * 1.12;
    return (rx + ry) <= reach;
}

- (void)setActive:(BOOL)active {
    if (active == _state.active) return;
    _state.active = active;
    if (active) {
        NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
        pid_t myPid = getpid();
        _savedApp = (front && front.processIdentifier != myPid) ? front : nil;
        _savedWindowID = kCGNullWindowID;
        _lastPreviewMs = 0.0;
        if (_savedApp) {
            CFArrayRef wins = CGWindowListCopyWindowInfo(
                kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
                kCGNullWindowID);
            if (wins) {
                CFIndex count = CFArrayGetCount(wins);
                for (CFIndex i = 0; i < count; ++i) {
                    CFDictionaryRef info = (CFDictionaryRef)CFArrayGetValueAtIndex(wins, i);
                    CFNumberRef pidRef = (CFNumberRef)CFDictionaryGetValue(info, kCGWindowOwnerPID);
                    CFNumberRef layerRef = (CFNumberRef)CFDictionaryGetValue(info, kCGWindowLayer);
                    CFNumberRef idRef = (CFNumberRef)CFDictionaryGetValue(info, kCGWindowNumber);
                    int pid = 0, layer = -1;
                    uint32_t wid = 0;
                    if (pidRef && layerRef && idRef &&
                        CFNumberGetValue(pidRef, kCFNumberIntType, &pid) &&
                        CFNumberGetValue(layerRef, kCFNumberIntType, &layer) &&
                        CFNumberGetValue(idRef, kCFNumberSInt32Type, &wid) &&
                        pid == _savedApp.processIdentifier && layer == 0) {
                        _savedWindowID = (CGWindowID)wid;
                        CFDictionaryRef boundsDict = (CFDictionaryRef)CFDictionaryGetValue(info, kCGWindowBounds);
                        if (boundsDict) {
                            CGRectMakeWithDictionaryRepresentation(boundsDict, &_savedWindowBounds);
                        }
                        break;
                    }
                }
                CFRelease(wins);
            }
        }
        _state.curl = kBaseCurl * 0.65;
        _state.curlVel = 420.0;
        _state.flash = 0.55;
        _state.hover = 0.0;
        _state.isHovering = NO;
        _state.phase = 0.0;
        _lastEscMs = 0.0;
        _lastNudgeMs = 0.0;
        [_window orderFrontRegardless];
        [self installTap];
        [_view setNeedsDisplay:YES];
        [self startAnimTimer];
    } else {
        _lastEscMs = 0.0;
        _lastNudgeMs = 0.0;
        _state.isHovering = NO;
        _state.hover = 0.0;
        [self stopAnimTimer];
        [self disableTap];
        [_window orderOut:nil];
        /* Automatic hide must never steal focus; only explicit reclaim restores it. */
        [self clearSavedApp];
    }
}

- (void)restoreSavedApp {
    NSRunningApplication *target = _savedApp;
    [self clearSavedApp];
    if (target && !target.terminated) {
        [target activateWithOptions:NSApplicationActivateIgnoringOtherApps];
    }
}

- (void)clearSavedApp {
    _savedApp = nil;
    _savedWindowID = kCGNullWindowID;
    _savedWindowBounds = CGRectZero;
    if (_previewWindow) {
        [_previewWindow orderOut:nil];
    }
    if (_state.previewImage) {
        CGImageRelease(_state.previewImage);
        _state.previewImage = NULL;
    }
}

- (void)finishWithJson:(const char *)jsonLine restoreFocus:(BOOL)restoreFocus {
    if (_exiting) return;
    _exiting = YES;
    _state.active = NO;
    [self stopAnimTimer];
    if (_timeoutTimer) {
        [_timeoutTimer invalidate];
        _timeoutTimer = nil;
    }
    [self disableTap];
    [_window orderOut:nil];
    if (restoreFocus) {
        [self restoreSavedApp];
    } else {
        [self clearSavedApp];
    }
    emit_json(jsonLine);
    if (_stdinSource) { dispatch_source_cancel(_stdinSource); _stdinSource = nil; }
    if (_sigIntSource) { dispatch_source_cancel(_sigIntSource); _sigIntSource = nil; }
    if (_sigTermSource) { dispatch_source_cancel(_sigTermSource); _sigTermSource = nil; }
    if (_sigHupSource) { dispatch_source_cancel(_sigHupSource); _sigHupSource = nil; }
    [NSApp terminate:nil];
}

- (void)reclaimWithReason:(const char *)reason {
    if (_exiting || _reclaimQueued) return;
    _reclaimQueued = YES;
    _state.active = NO;
    if (_eventTap) {
        CGEventTapEnable(_eventTap, false);
    }
    NSString *reasonStr = [NSString stringWithUTF8String:reason];
    dispatch_async(dispatch_get_main_queue(), ^{
        char msg[128];
        snprintf(msg, sizeof(msg), "{\"event\":\"reclaim\",\"reason\":\"%s\"}", [reasonStr UTF8String]);
        [self finishWithJson:msg restoreFocus:YES];
    });
}

- (void)closeWithReason:(const char *)reason {
    char msg[128];
    snprintf(msg, sizeof(msg), "{\"event\":\"closed\",\"reason\":\"%s\"}", reason);
    [self finishWithJson:msg restoreFocus:NO];
}

- (CGEventRef)handleTapEvent:(CGEventRef)event type:(CGEventType)type {
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        if (_state.active && _eventTap) {
            CGEventTapEnable(_eventTap, true);
        }
        return event;
    }
    if (!_state.active || _exiting) {
        return event;
    }

    /* Pass through synthetic events so DeskDive's own input flows untouched. */
    int64_t userData = CGEventGetIntegerValueField(event, kCGEventSourceUserData);
    int64_t srcState = CGEventGetIntegerValueField(event, kCGEventSourceStateID);
    if (userData != 0 || srcState != kCGEventSourceStateHIDSystemState) {
        _xtestSkipped++;
        return event;
    }

    switch (type) {
        case kCGEventMouseMoved:
        case kCGEventLeftMouseDragged:
        case kCGEventRightMouseDragged:
        case kCGEventOtherMouseDragged:
            _state.isHovering = YES;
            _lastMotionMs = now_ms();
            [self triggerNudge:28.0];
            return NULL;

        case kCGEventLeftMouseDown:
            [self reclaimWithReason:"click"];
            return NULL;

        case kCGEventRightMouseDown:
        case kCGEventOtherMouseDown:
            [self triggerNudge:180.0];
            return NULL;

        case kCGEventScrollWheel:
            [self triggerNudge:100.0];
            return NULL;

        case kCGEventKeyDown: {
            int64_t keycode = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
            if (keycode == kEscapeKeyCode) {
                double t = now_ms();
                if (_lastEscMs > 0 && (t - _lastEscMs) <= kDoubleEscMs) {
                    [self reclaimWithReason:"double_escape"];
                    return NULL;
                }
                _lastEscMs = t;
            } else {
                _lastEscMs = 0.0;
            }
            [self triggerNudge:165.0];
            return NULL;
        }

        case kCGEventLeftMouseUp:
        case kCGEventRightMouseUp:
        case kCGEventOtherMouseUp:
        case kCGEventKeyUp:
        case kCGEventFlagsChanged:
        default:
            return NULL;
    }
}

- (void)processStdinLine:(const char *)line length:(size_t)len {
    while (len > 0 && line[len - 1] == '\r') {
        len--;
    }
    if (len == 4 && memcmp(line, "show", 4) == 0) {
        [self setActive:YES];
    } else if (len == 4 && memcmp(line, "hide", 4) == 0) {
        [self setActive:NO];
    } else if (len == 4 && memcmp(line, "quit", 4) == 0) {
        [self closeWithReason:"quit"];
    }
}

- (void)setupStdinReader {
    int flags = fcntl(STDIN_FILENO, F_GETFL, 0);
    if (flags >= 0) {
        (void)fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK);
    }
    __weak PageCurlController *weakSelf = self;
    dispatch_queue_t queue = dispatch_get_main_queue();
    _stdinSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, queue);
    if (!_stdinSource) return;

    dispatch_source_set_event_handler(_stdinSource, ^{
        PageCurlController *strongSelf = weakSelf;
        if (!strongSelf || strongSelf.exiting) return;

        char chunk[512];
        for (;;) {
            ssize_t n = read(STDIN_FILENO, chunk, sizeof(chunk));
            if (n == 0) {
                [strongSelf closeWithReason:"eof"];
                return;
            }
            if (n < 0) {
                if (errno == EINTR) continue;
                if (errno == EAGAIN || errno == EWOULDBLOCK) return;
                [strongSelf closeWithReason:"eof"];
                return;
            }

            for (ssize_t i = 0; i < n; ++i) {
                char c = chunk[i];
                if (c == '\n') {
                    if (!strongSelf->_stdinOverflow) {
                        [strongSelf processStdinLine:strongSelf->_stdinBuf length:strongSelf->_stdinLen];
                        if (strongSelf.exiting) return;
                    }
                    strongSelf->_stdinLen = 0;
                    strongSelf->_stdinOverflow = NO;
                } else if (!strongSelf->_stdinOverflow) {
                    if (strongSelf->_stdinLen < sizeof(strongSelf->_stdinBuf)) {
                        strongSelf->_stdinBuf[strongSelf->_stdinLen++] = c;
                    } else {
                        strongSelf->_stdinOverflow = YES;
                    }
                }
            }
        }
    });
    dispatch_resume(_stdinSource);
}

- (dispatch_source_t)watchSignal:(int)sig {
    signal(sig, SIG_IGN);
    __weak PageCurlController *weakSelf = self;
    dispatch_source_t src = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, (uintptr_t)sig, 0, dispatch_get_main_queue());
    if (!src) return NULL;
    dispatch_source_set_event_handler(src, ^{
        PageCurlController *strongSelf = weakSelf;
        if (strongSelf) {
            [strongSelf closeWithReason:"signal"];
        }
    });
    dispatch_resume(src);
    return src;
}

- (void)setupSignals {
    _sigIntSource = [self watchSignal:SIGINT];
    _sigTermSource = [self watchSignal:SIGTERM];
    _sigHupSource = [self watchSignal:SIGHUP];
    signal(SIGPIPE, SIG_IGN);
}

- (void)onTimeout:(NSTimer *)timer {
    (void)timer;
    [self closeWithReason:"timeout"];
}

- (void)start {
    [self setupWindow];
    [self setupStdinReader];
    [self setupSignals];

    if (_timeoutSecs > 0.0) {
        _timeoutTimer = [NSTimer timerWithTimeInterval:_timeoutSecs
                                                target:self
                                              selector:@selector(onTimeout:)
                                              userInfo:nil
                                               repeats:NO];
        [[NSRunLoop mainRunLoop] addTimer:_timeoutTimer forMode:NSRunLoopCommonModes];
    }

    if (!_startHidden) {
        [self setActive:YES];
    }

    char readyMsg[128];
    snprintf(readyMsg, sizeof(readyMsg),
             "{\"event\":\"ready\",\"grabbed\":%d,\"xtest_skipped\":%d,\"no_grab\":%s}",
             _grabbedCount, _xtestSkipped, _noGrab ? "true" : "false");
    emit_json(readyMsg);
}

@end

int main(int argc, char **argv) {
    @autoreleasepool {
        bool noGrab = false;
        bool startHidden = false;
        double timeoutSecs = 0.0;

        for (int i = 1; i < argc; ++i) {
            if (strcmp(argv[i], "--no-grab") == 0) {
                noGrab = true;
            } else if (strcmp(argv[i], "--hidden") == 0) {
                startHidden = true;
            } else if (strcmp(argv[i], "--timeout") == 0) {
                if (i + 1 >= argc) {
                    fprintf(stderr, "deskdive-pagecurl: --timeout requires a positive number of seconds\n");
                    return 2;
                }
                const char *val = argv[++i];
                char *end = NULL;
                errno = 0;
                double parsed = strtod(val, &end);
                if (errno == ERANGE || end == val || *end != '\0' || !isfinite(parsed) || parsed <= 0.0) {
                    fprintf(stderr, "deskdive-pagecurl: invalid --timeout value '%s'\n", val);
                    return 2;
                }
                timeoutSecs = parsed;
            }
        }

        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];

        PageCurlController *controller = [[PageCurlController alloc] init];
        controller.noGrab = noGrab ? YES : NO;
        controller.startHidden = startHidden ? YES : NO;
        controller.timeoutSecs = timeoutSecs;
        [controller start];

        [app run];
    }
    return 0;
}
