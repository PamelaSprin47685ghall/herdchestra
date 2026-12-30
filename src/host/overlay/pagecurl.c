/*
 * deskdive-pagecurl: Translucent design-forward top-left page-curl overlay
 * with XInput2 physical slave-device input swallowing (leaving XTEST synthetic
 * events untouched for DeskDive).
 *
 * Build:
 *   gcc -O2 -Wall -Wextra -o src/host/overlay/deskdive-pagecurl src/host/overlay/pagecurl.c \
 *     $(pkg-config --cflags --libs x11 xi xext xfixes xrender cairo) -lm
 *
 * Control protocol (line-delimited):
 *   stdin:  "show\n" | "hide\n" | "quit\n"  (EOF => immediate ungrab & exit)
 *   stdout: {"event":"ready","grabbed":N,"xtest_skipped":M,"no_grab":bool}
 *           {"event":"reclaim","reason":"click"|"double_escape"}
 *           {"event":"closed","reason":"quit"|"eof"|"timeout"|"signal"}
 */

#define _POSIX_C_SOURCE 200809L

#include <cairo/cairo-xlib.h>
#include <cairo/cairo.h>
#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <X11/Xatom.h>
#include <X11/XKBlib.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/XInput2.h>
#include <X11/extensions/Xfixes.h>
#include <X11/extensions/shape.h>
#include <X11/keysym.h>

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#define WIN_SIZE        236
#define MAX_GRABS       64
#define BASE_CURL       112.0
#define HOVER_CURL      136.0
#define DOUBLE_ESC_MS   450.0

static volatile sig_atomic_t g_stop = 0;

static void on_signal(int sig) {
    (void)sig;
    g_stop = 1;
}

static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

static bool contains_ci(const char *haystack, const char *needle) {
    if (!haystack || !needle) return false;
    size_t nlen = strlen(needle);
    for (const char *p = haystack; *p; ++p) {
        size_t i = 0;
        while (i < nlen && p[i] && tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])) {
            ++i;
        }
        if (i == nlen) return true;
    }
    return false;
}

typedef struct {
    Display *dpy;
    int screen;
    Window root;
    Window win;
    Visual *visual;
    Colormap cmap;
    int depth;
    int xi_opcode;
    cairo_surface_t *surface;
    cairo_t *cr;

    int grabbed_ids[MAX_GRABS];
    int grabbed_count;
    int xtest_skipped;
    bool no_grab;
    bool active;
    bool mapped;
    bool discard_stdin_line;
    Atom atom_net_active_window;
    Window saved_focus_win;
    bool has_saved_focus;
    Window preview_win;
    bool preview_mapped;
    int preview_x;
    int preview_y;
    int preview_w;
    int preview_h;
    cairo_surface_t *preview_surf;
    cairo_t *preview_cr;
    double last_motion_ms;
    double last_preview_ms;

    /* Spring animation state */
    double curl;        /* current fold size (px) */
    double curl_vel;
    double flash;       /* 0..1 cyan-indigo glow on swallowed input */
    double hover;       /* 0..1 smooth hover state */
    bool is_hovering;
    double phase;       /* breathing time */
    double last_esc_ms;
    double last_nudge_ms;
    double start_ms;
    double timeout_ms;
    double last_frame_ms;
} App;

static void emit_json(const char *line) {
    fputs(line, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static void set_window_hints(App *app) {
    Atom wm_type = XInternAtom(app->dpy, "_NET_WM_WINDOW_TYPE", False);
    Atom wm_type_notif = XInternAtom(app->dpy, "_NET_WM_WINDOW_TYPE_NOTIFICATION", False);
    XChangeProperty(app->dpy, app->win, wm_type, XA_ATOM, 32, PropModeReplace,
                    (unsigned char *)&wm_type_notif, 1);

    Atom wm_state = XInternAtom(app->dpy, "_NET_WM_STATE", False);
    Atom states[3] = {
        XInternAtom(app->dpy, "_NET_WM_STATE_ABOVE", False),
        XInternAtom(app->dpy, "_NET_WM_STATE_STICKY", False),
        XInternAtom(app->dpy, "_NET_WM_STATE_SKIP_TASKBAR", False),
    };
    XChangeProperty(app->dpy, app->win, wm_state, XA_ATOM, 32, PropModeReplace,
                    (unsigned char *)states, 3);

    /* Empty window input shape so non-grabbed/synthetic clicks pass right through. */
    XserverRegion region = XFixesCreateRegion(app->dpy, NULL, 0);
    XFixesSetWindowShapeRegion(app->dpy, app->win, ShapeInput, 0, 0, region);
    XFixesDestroyRegion(app->dpy, region);
}

static bool create_overlay_window(App *app) {
    XVisualInfo vinfo;
    if (!XMatchVisualInfo(app->dpy, app->screen, 32, TrueColor, &vinfo)) {
        fprintf(stderr, "deskdive-pagecurl: no 32-bit TrueColor ARGB visual available\n");
        return false;
    }
    app->visual = vinfo.visual;
    app->depth = vinfo.depth;
    app->cmap = XCreateColormap(app->dpy, app->root, app->visual, AllocNone);

    XSetWindowAttributes attrs;
    memset(&attrs, 0, sizeof(attrs));
    attrs.colormap = app->cmap;
    attrs.background_pixel = 0;
    attrs.border_pixel = 0;
    attrs.override_redirect = True;
    attrs.save_under = True;

    unsigned long mask = CWColormap | CWBackPixel | CWBorderPixel | CWOverrideRedirect | CWSaveUnder;
    app->win = XCreateWindow(
        app->dpy, app->root,
        0, 0, WIN_SIZE, WIN_SIZE,
        0, app->depth, InputOutput, app->visual,
        mask, &attrs);

    XStoreName(app->dpy, app->win, "deskdive-pagecurl");
    set_window_hints(app);

    app->surface = cairo_xlib_surface_create(app->dpy, app->win, app->visual, WIN_SIZE, WIN_SIZE);
    app->cr = cairo_create(app->surface);
    return true;
}

static bool init_xi2(App *app) {
    int event, error;
    if (!XQueryExtension(app->dpy, "XInputExtension", &app->xi_opcode, &event, &error)) {
        fprintf(stderr, "deskdive-pagecurl: XInputExtension unavailable\n");
        return false;
    }
    int major = 2, minor = 2;
    if (XIQueryVersion(app->dpy, &major, &minor) != Success || major < 2) {
        fprintf(stderr, "deskdive-pagecurl: XI2 unavailable\n");
        return false;
    }
    return true;
}

static void ungrab_all(App *app) {
    for (int i = 0; i < app->grabbed_count; ++i) {
        XIUngrabDevice(app->dpy, app->grabbed_ids[i], CurrentTime);
    }
    app->grabbed_count = 0;
    XFlush(app->dpy);
}

static void grab_physical_slaves(App *app) {
    if (app->no_grab) return;
    ungrab_all(app);
    app->xtest_skipped = 0;

    int ndevices = 0;
    XIDeviceInfo *devs = XIQueryDevice(app->dpy, XIAllDevices, &ndevices);
    if (!devs) return;

    unsigned char mask_bytes[XIMaskLen(XI_LASTEVENT)];
    memset(mask_bytes, 0, sizeof(mask_bytes));
    XISetMask(mask_bytes, XI_KeyPress);
    XISetMask(mask_bytes, XI_KeyRelease);
    XISetMask(mask_bytes, XI_ButtonPress);
    XISetMask(mask_bytes, XI_ButtonRelease);
    XISetMask(mask_bytes, XI_Motion);

    XIEventMask evmask;
    evmask.deviceid = XIAllDevices;
    evmask.mask_len = sizeof(mask_bytes);
    evmask.mask = mask_bytes;

    for (int i = 0; i < ndevices && app->grabbed_count < MAX_GRABS; ++i) {
        XIDeviceInfo *d = &devs[i];
        if (!d->enabled) continue;
        if (d->use != XISlavePointer && d->use != XISlaveKeyboard) continue;
        /* Skip XTEST synthetic devices so DeskDive's actions flow untouched. */
        if (contains_ci(d->name, "xtest")) {
            app->xtest_skipped++;
            continue;
        }
        evmask.deviceid = d->deviceid;
        Status st = XIGrabDevice(
            app->dpy, d->deviceid, app->root, CurrentTime,
            None, XIGrabModeAsync, XIGrabModeAsync,
            False, &evmask);
        if (st == GrabSuccess) {
            app->grabbed_ids[app->grabbed_count++] = d->deviceid;
        }
    }
    XIFreeDeviceInfo(devs);
    XFlush(app->dpy);
}

static void draw_page_curl(App *app) {
    cairo_t *cr = app->cr;

    /* Clear to fully transparent */
    cairo_save(cr);
    cairo_set_operator(cr, CAIRO_OPERATOR_SOURCE);
    cairo_set_source_rgba(cr, 0, 0, 0, 0);
    cairo_paint(cr);
    cairo_restore(cr);

    double s = app->curl;
    double h = app->hover;
    double f = app->flash;

    double top_x = s;
    double left_y = s;
    double belly = s * (0.065 + 0.025 * h + 0.015 * f);

    /* 1) Revealed corner underneath the curl (frosted obsidian glass veil) */
    cairo_save(cr);
    cairo_new_path(cr);
    cairo_move_to(cr, 0, 0);
    cairo_line_to(cr, top_x, 0);
    cairo_curve_to(cr,
                   top_x * 0.62 - belly * 0.35, left_y * 0.34 + belly * 0.35,
                   top_x * 0.34 + belly * 0.35, left_y * 0.62 - belly * 0.35,
                   0, left_y);
    cairo_close_path(cr);

    cairo_pattern_t *under = cairo_pattern_create_radial(
        s * 0.16, s * 0.16, 4.0,
        s * 0.16, s * 0.16, s * 0.92);
    cairo_pattern_add_color_stop_rgba(under, 0.0,
        0.10 + 0.16 * f, 0.13 + 0.24 * f, 0.22 + 0.26 * f, 0.72 + 0.12 * h);
    cairo_pattern_add_color_stop_rgba(under, 0.55,
        0.07, 0.09, 0.14, 0.56 + 0.10 * h);
    cairo_pattern_add_color_stop_rgba(under, 1.0,
        0.04, 0.05, 0.09, 0.40);
    cairo_set_source(cr, under);
    cairo_fill_preserve(cr);
    cairo_pattern_destroy(under);

    /* Subtle cool ambient glow inside the corner */
    cairo_pattern_t *glow = cairo_pattern_create_radial(
        0, 0, 2.0, 0, 0, s * 0.78);
    cairo_pattern_add_color_stop_rgba(glow, 0.0, 0.45, 0.74, 1.0, 0.20 + 0.22 * h + 0.30 * f);
    cairo_pattern_add_color_stop_rgba(glow, 1.0, 0.45, 0.74, 1.0, 0.0);
    cairo_set_source(cr, glow);
    cairo_fill(cr);
    cairo_pattern_destroy(glow);

    /* Crisp inner screen-edge hairline */
    cairo_set_line_width(cr, 1.0);
    cairo_set_source_rgba(cr, 0.75, 0.88, 1.0, 0.34 + 0.25 * h + 0.30 * f);
    cairo_move_to(cr, 0.5, left_y - 2);
    cairo_line_to(cr, 0.5, 0.5);
    cairo_line_to(cr, top_x - 2, 0.5);
    cairo_stroke(cr);

    /* Minimalist takeover icon inside the revealed corner (pause / reclaim glyph) */
    double ix = s * 0.24;
    double iy = s * 0.24;
    double ir = 11.0 + 1.5 * h;
    cairo_arc(cr, ix, iy, ir, 0, 2 * M_PI);
    cairo_set_source_rgba(cr, 1.0, 1.0, 1.0, 0.10 + 0.10 * h + 0.14 * f);
    cairo_fill_preserve(cr);
    cairo_set_line_width(cr, 1.0);
    cairo_set_source_rgba(cr, 1.0, 1.0, 1.0, 0.42 + 0.32 * h + 0.24 * f);
    cairo_stroke(cr);

    cairo_set_source_rgba(cr, 1.0, 1.0, 1.0, 0.82 + 0.16 * h);
    double bw = 2.6, bh = 8.4, bgap = 2.6;
    cairo_rectangle(cr, ix - bgap - bw / 2.0, iy - bh / 2.0, bw, bh);
    cairo_rectangle(cr, ix + bgap - bw / 2.0, iy - bh / 2.0, bw, bh);
    cairo_fill(cr);
    cairo_restore(cr);

    /* 2) Soft cast shadow onto the desktop outside the curled flap */
    cairo_save(cr);
    double sh_spread = 22.0 + 10.0 * h + 6.0 * f;
    cairo_new_path(cr);
    cairo_move_to(cr, top_x, 0);
    cairo_line_to(cr, top_x + sh_spread * 0.55, sh_spread * 0.55);
    cairo_line_to(cr, sh_spread * 0.55, left_y + sh_spread * 0.55);
    cairo_line_to(cr, 0, left_y);
    cairo_close_path(cr);

    cairo_pattern_t *shadow = cairo_pattern_create_linear(
        s * 0.5, s * 0.5, s * 0.5 + sh_spread * 0.68, s * 0.5 + sh_spread * 0.68);
    cairo_pattern_add_color_stop_rgba(shadow, 0.0, 0.02, 0.04, 0.08, 0.36 + 0.10 * h);
    cairo_pattern_add_color_stop_rgba(shadow, 0.45, 0.02, 0.04, 0.08, 0.14 + 0.04 * h);
    cairo_pattern_add_color_stop_rgba(shadow, 1.0, 0.0, 0.0, 0.0, 0.0);
    cairo_set_source(cr, shadow);
    cairo_fill(cr);
    cairo_pattern_destroy(shadow);
    cairo_restore(cr);

    /* 3) Curled-back translucent frosted acetate/vellum flap (Bezier shape) */
    double tip_x = s * (0.56 + 0.06 * h + 0.03 * f);
    double tip_y = s * (0.56 + 0.06 * h + 0.03 * f);
    double curl_lift = s * (0.045 + 0.02 * h);

    cairo_save(cr);
    cairo_new_path(cr);
    cairo_move_to(cr, top_x, 0);
    cairo_curve_to(cr,
                   top_x - s * 0.14, s * 0.24 - curl_lift * 0.25,
                   tip_x + s * 0.16, tip_y - s * 0.14,
                   tip_x, tip_y);
    cairo_curve_to(cr,
                   tip_x - s * 0.14, tip_y + s * 0.16,
                   s * 0.24 - curl_lift * 0.25, left_y - s * 0.14,
                   0, left_y);
    cairo_curve_to(cr,
                   top_x * 0.34 + belly * 0.35, left_y * 0.62 - belly * 0.35,
                   top_x * 0.62 - belly * 0.35, left_y * 0.34 + belly * 0.35,
                   top_x, 0);
    cairo_close_path(cr);

    cairo_pattern_t *flap = cairo_pattern_create_linear(
        s * 0.38, s * 0.38, tip_x + 4.0, tip_y + 4.0);
    cairo_pattern_add_color_stop_rgba(flap, 0.0,
        0.58, 0.66, 0.80, 0.44 + 0.08 * h);
    cairo_pattern_add_color_stop_rgba(flap, 0.32,
        0.92, 0.95, 1.00, 0.68 + 0.10 * h);
    cairo_pattern_add_color_stop_rgba(flap, 0.68,
        0.97, 0.98, 1.00, 0.56 + 0.10 * h);
    cairo_pattern_add_color_stop_rgba(flap, 1.0,
        0.74 + 0.12 * f, 0.86 + 0.10 * f, 1.00, 0.42 + 0.14 * h + 0.20 * f);
    cairo_set_source(cr, flap);
    cairo_fill_preserve(cr);
    cairo_pattern_destroy(flap);

    cairo_set_line_width(cr, 1.15);
    cairo_set_source_rgba(cr,
        0.95 - 0.12 * f, 0.97, 1.00, 0.64 + 0.24 * h + 0.16 * f);
    cairo_stroke(cr);

    cairo_new_path(cr);
    cairo_move_to(cr, top_x * 0.84, s * 0.06);
    cairo_curve_to(cr,
                   s * 0.58, s * 0.36,
                   s * 0.36, s * 0.58,
                   s * 0.06, left_y * 0.84);
    cairo_set_line_width(cr, 1.4);
    cairo_set_source_rgba(cr, 1.0, 1.0, 1.0, 0.36 + 0.20 * h + 0.22 * f);
    cairo_stroke(cr);

    cairo_arc(cr, tip_x - 3.5, tip_y - 3.5, 2.0 + 0.8 * h + 1.0 * f, 0, 2 * M_PI);
    cairo_set_source_rgba(cr, 0.48, 0.78, 1.0, 0.55 + 0.30 * h + 0.30 * f);
    cairo_fill(cr);
    cairo_restore(cr);

    cairo_surface_flush(app->surface);
    XFlush(app->dpy);
}

static void trigger_nudge(App *app, double impulse) {
    double t = now_ms();
    if (t - app->last_nudge_ms < 55.0) return;
    app->last_nudge_ms = t;
    app->curl_vel += impulse;
    app->flash = fmin(1.0, app->flash + 0.78);
}

static int ignore_x_error(Display *dpy, XErrorEvent *ev) {
    (void)dpy;
    (void)ev;
    return 0;
}

static void clear_saved_focus(App *app) {
    app->saved_focus_win = None;
    app->has_saved_focus = false;
}

static void save_active_window(App *app) {
    clear_saved_focus(app);
    if (app->atom_net_active_window != None) {
        Atom actual_type = None;
        int actual_format = 0;
        unsigned long nitems = 0, bytes_after = 0;
        unsigned char *prop = NULL;
        if (XGetWindowProperty(app->dpy, app->root, app->atom_net_active_window,
                               0, 1, False, XA_WINDOW, &actual_type, &actual_format,
                               &nitems, &bytes_after, &prop) == Success && prop) {
            if (actual_type == XA_WINDOW && actual_format == 32 && nitems == 1) {
                Window w = *(Window *)prop;
                if (w != None && w != app->win && w != app->root) {
                    app->saved_focus_win = w;
                    app->has_saved_focus = true;
                }
            }
            XFree(prop);
        }
    }
    if (!app->has_saved_focus) {
        Window focused = None;
        int revert = RevertToParent;
        if (XGetInputFocus(app->dpy, &focused, &revert) && focused != None &&
            focused != PointerRoot && focused != app->win && focused != app->root) {
            app->saved_focus_win = focused;
            app->has_saved_focus = true;
        }
    }
}

static void restore_active_window(App *app) {
    if (!app->has_saved_focus || app->saved_focus_win == None) return;
    Window target = app->saved_focus_win;
    clear_saved_focus(app);
    XErrorHandler prev = XSetErrorHandler(ignore_x_error);
    if (app->atom_net_active_window != None) {
        XEvent ev;
        memset(&ev, 0, sizeof(ev));
        ev.xclient.type = ClientMessage;
        ev.xclient.window = target;
        ev.xclient.message_type = app->atom_net_active_window;
        ev.xclient.format = 32;
        ev.xclient.data.l[0] = 2;
        ev.xclient.data.l[1] = CurrentTime;
        ev.xclient.data.l[2] = 0;
        XSendEvent(app->dpy, app->root, False,
                   SubstructureRedirectMask | SubstructureNotifyMask, &ev);
    }
    XRaiseWindow(app->dpy, target);
    XSetInputFocus(app->dpy, target, RevertToParent, CurrentTime);
    XSync(app->dpy, False);
    XSetErrorHandler(prev);
}

static void destroy_preview(App *app) {
    if (app->preview_mapped && app->preview_win != None) {
        XUnmapWindow(app->dpy, app->preview_win);
        app->preview_mapped = false;
    }
    if (app->preview_cr) {
        cairo_destroy(app->preview_cr);
        app->preview_cr = NULL;
    }
    if (app->preview_surf) {
        cairo_surface_destroy(app->preview_surf);
        app->preview_surf = NULL;
    }
    if (app->preview_win != None) {
        XDestroyWindow(app->dpy, app->preview_win);
        app->preview_win = None;
    }
    app->preview_w = 0;
    app->preview_h = 0;
    app->last_preview_ms = 0.0;
}

static void set_window_clickthrough(App *app, Window win) {
    Atom wm_type = XInternAtom(app->dpy, "_NET_WM_WINDOW_TYPE", False);
    Atom wm_type_notif = XInternAtom(app->dpy, "_NET_WM_WINDOW_TYPE_NOTIFICATION", False);
    XChangeProperty(app->dpy, win, wm_type, XA_ATOM, 32, PropModeReplace,
                    (unsigned char *)&wm_type_notif, 1);
    Atom wm_state = XInternAtom(app->dpy, "_NET_WM_STATE", False);
    Atom states[3] = {
        XInternAtom(app->dpy, "_NET_WM_STATE_ABOVE", False),
        XInternAtom(app->dpy, "_NET_WM_STATE_STICKY", False),
        XInternAtom(app->dpy, "_NET_WM_STATE_SKIP_TASKBAR", False),
    };
    XChangeProperty(app->dpy, win, wm_state, XA_ATOM, 32, PropModeReplace,
                    (unsigned char *)states, 3);
    XserverRegion region = XFixesCreateRegion(app->dpy, NULL, 0);
    XFixesSetWindowShapeRegion(app->dpy, win, ShapeInput, 0, 0, region);
    XFixesDestroyRegion(app->dpy, region);
}

static void set_window_opacity(App *app, Window win, double alpha) {
    if (alpha < 0.0) alpha = 0.0;
    if (alpha > 1.0) alpha = 1.0;
    unsigned long val = (unsigned long)(alpha * 4294967295.0);
    Atom atom = XInternAtom(app->dpy, "_NET_WM_WINDOW_OPACITY", False);
    XChangeProperty(app->dpy, win, atom, XA_CARDINAL, 32, PropModeReplace,
                    (unsigned char *)&val, 1);
}

static void refresh_preview(App *app) {
    if (!app->has_saved_focus || app->saved_focus_win == None) return;
    double t = now_ms();
    if (app->preview_mapped && (t - app->last_preview_ms) < 120.0) return;
    app->last_preview_ms = t;

    XErrorHandler prev = XSetErrorHandler(ignore_x_error);
    XWindowAttributes wa;
    memset(&wa, 0, sizeof(wa));
    Status ok = XGetWindowAttributes(app->dpy, app->saved_focus_win, &wa);
    if (!ok || wa.map_state != IsViewable || wa.width <= 0 || wa.height <= 0) {
        XSetErrorHandler(prev);
        destroy_preview(app);
        return;
    }
    int sx = 0, sy = 0;
    Window child = None;
    XTranslateCoordinates(app->dpy, app->saved_focus_win, app->root, 0, 0, &sx, &sy, &child);
    XImage *img = XGetImage(app->dpy, app->saved_focus_win, 0, 0,
                            (unsigned int)wa.width, (unsigned int)wa.height,
                            AllPlanes, ZPixmap);
    XSetErrorHandler(prev);
    if (!img) return;

    if (app->preview_win == None || app->preview_w != wa.width || app->preview_h != wa.height ||
        app->preview_x != sx || app->preview_y != sy) {
        if (app->preview_win == None || app->preview_w != wa.width || app->preview_h != wa.height) {
            destroy_preview(app);
            XSetWindowAttributes attrs;
            memset(&attrs, 0, sizeof(attrs));
            attrs.colormap = app->cmap;
            attrs.background_pixel = 0;
            attrs.border_pixel = 0;
            attrs.override_redirect = True;
            attrs.save_under = True;
            unsigned long mask = CWColormap | CWBackPixel | CWBorderPixel | CWOverrideRedirect | CWSaveUnder;
            app->preview_win = XCreateWindow(
                app->dpy, app->root,
                sx, sy, (unsigned int)wa.width, (unsigned int)wa.height,
                0, app->depth, InputOutput, app->visual, mask, &attrs);
            set_window_clickthrough(app, app->preview_win);
            app->preview_surf = cairo_xlib_surface_create(
                app->dpy, app->preview_win, app->visual, wa.width, wa.height);
            app->preview_cr = cairo_create(app->preview_surf);
            app->preview_w = wa.width;
            app->preview_h = wa.height;
        } else {
            XMoveWindow(app->dpy, app->preview_win, sx, sy);
        }
        app->preview_x = sx;
        app->preview_y = sy;
    }

    if (app->preview_cr) {
        cairo_surface_t *src = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, wa.width, wa.height);
        if (cairo_surface_status(src) == CAIRO_STATUS_SUCCESS) {
            unsigned char *dst_data = cairo_image_surface_get_data(src);
            int dst_stride = cairo_image_surface_get_stride(src);
            unsigned long rm = img->red_mask ? img->red_mask : 0x00ff0000UL;
            unsigned long gm = img->green_mask ? img->green_mask : 0x0000ff00UL;
            unsigned long bm = img->blue_mask ? img->blue_mask : 0x000000ffUL;
            int rs = 0, gs = 0, bs = 0;
            while (rs < 32 && ((rm >> rs) & 1UL) == 0) rs++;
            while (gs < 32 && ((gm >> gs) & 1UL) == 0) gs++;
            while (bs < 32 && ((bm >> bs) & 1UL) == 0) bs++;
            unsigned long rmax = rm >> rs;
            unsigned long gmax = gm >> gs;
            unsigned long bmax = bm >> bs;
            if (rmax == 0) rmax = 255;
            if (gmax == 0) gmax = 255;
            if (bmax == 0) bmax = 255;

            for (int y = 0; y < wa.height; ++y) {
                uint32_t *row = (uint32_t *)(dst_data + y * dst_stride);
                for (int x = 0; x < wa.width; ++x) {
                    unsigned long p = XGetPixel(img, x, y);
                    uint32_t r = (uint32_t)(((p & rm) >> rs) * 255UL / rmax);
                    uint32_t g = (uint32_t)(((p & gm) >> gs) * 255UL / gmax);
                    uint32_t b = (uint32_t)(((p & bm) >> bs) * 255UL / bmax);
                    row[x] = (0xffU << 24) | (r << 16) | (g << 8) | b;
                }
            }
            cairo_surface_mark_dirty(src);
            cairo_set_operator(app->preview_cr, CAIRO_OPERATOR_SOURCE);
            cairo_set_source_surface(app->preview_cr, src, 0.0, 0.0);
            cairo_paint(app->preview_cr);
            cairo_set_operator(app->preview_cr, CAIRO_OPERATOR_OVER);
            cairo_set_line_width(app->preview_cr, 3.0);
            cairo_set_source_rgba(app->preview_cr, 0.48, 0.78, 1.0, 0.72);
            cairo_rectangle(app->preview_cr, 1.5, 1.5, wa.width - 3.0, wa.height - 3.0);
            cairo_stroke(app->preview_cr);
            cairo_surface_flush(app->preview_surf);
        }
        cairo_surface_destroy(src);
    }
    XDestroyImage(img);

    if (!app->preview_mapped && app->preview_win != None) {
        XMapRaised(app->dpy, app->preview_win);
        XRaiseWindow(app->dpy, app->win);
        app->preview_mapped = true;
    }
    set_window_opacity(app, app->preview_win, 0.90);
    XFlush(app->dpy);
}

static void set_active(App *app, bool active) {
    if (active == app->active) return;
    app->active = active;
    app->last_esc_ms = 0.0;
    app->last_nudge_ms = 0.0;
    app->is_hovering = false;
    if (active) {
        save_active_window(app);
        if (!app->mapped) {
            XMapRaised(app->dpy, app->win);
            app->mapped = true;
        }
        app->curl = BASE_CURL * 0.65;
        app->curl_vel = 420.0;
        app->flash = 0.55;
        app->hover = 0.0;
        app->last_frame_ms = now_ms();
        grab_physical_slaves(app);
        draw_page_curl(app);
    } else {
        ungrab_all(app);
        if (app->mapped) {
            XUnmapWindow(app->dpy, app->win);
            app->mapped = false;
        }
        destroy_preview(app);
        /* "hide" is an automatic dismiss (e.g. agent turn ended). Only an
         * explicit user reclaim restores the pre-overlay foreground window. */
        clear_saved_focus(app);
        XFlush(app->dpy);
    }
}

static void handle_xi_event(App *app, XIDeviceEvent *ev, bool *want_reclaim, const char **reclaim_reason) {
    if (!app->active) return;

    switch (ev->evtype) {
        case XI_Motion:
            app->is_hovering = true;
            app->last_motion_ms = now_ms();
            trigger_nudge(app, 28.0);
            break;
        case XI_ButtonPress:
            app->last_esc_ms = 0.0;
            if (ev->detail == 1) {
                *want_reclaim = true;
                *reclaim_reason = "click";
            } else {
                trigger_nudge(app, 180.0);
            }
            break;
        case XI_KeyPress: {
            KeySym sym = XkbKeycodeToKeysym(app->dpy, (KeyCode)ev->detail, 0, 0);
            if (sym == XK_Escape) {
                double t = now_ms();
                if (app->last_esc_ms > 0 && (t - app->last_esc_ms) <= DOUBLE_ESC_MS) {
                    *want_reclaim = true;
                    *reclaim_reason = "double_escape";
                    break;
                }
                app->last_esc_ms = t;
            } else {
                app->last_esc_ms = 0.0;
            }
            trigger_nudge(app, 165.0);
            break;
        }
        default:
            break;
    }
}

static bool handle_stdin(App *app, char *buf, size_t *len, size_t cap, bool *want_quit, const char **close_reason) {
    ssize_t n = read(STDIN_FILENO, buf + *len, cap - 1 - *len);
    if (n <= 0) {
        if (n == 0) {
            *want_quit = true;
            *close_reason = "eof";
            return false;
        }
        if (errno == EAGAIN || errno == EINTR) return true;
        *want_quit = true;
        *close_reason = "eof";
        return false;
    }
    *len += (size_t)n;
    buf[*len] = '\0';

    char *start = buf;
    char *nl;
    while ((nl = strchr(start, '\n')) != NULL) {
        *nl = '\0';
        if (app->discard_stdin_line) {
            app->discard_stdin_line = false;
            start = nl + 1;
            continue;
        }
        size_t slen = strlen(start);
        if (slen > 0 && start[slen - 1] == '\r') {
            start[slen - 1] = '\0';
        }
        if (strcmp(start, "show") == 0) {
            set_active(app, true);
        } else if (strcmp(start, "hide") == 0) {
            set_active(app, false);
        } else if (strcmp(start, "quit") == 0) {
            *want_quit = true;
            *close_reason = "quit";
            return false;
        }
        start = nl + 1;
    }
    size_t rem = strlen(start);
    if (rem >= cap - 1) {
        app->discard_stdin_line = true;
        *len = 0;
    } else {
        if (rem > 0 && start != buf) memmove(buf, start, rem);
        *len = rem;
    }
    return true;
}

int main(int argc, char **argv) {
    App app;
    memset(&app, 0, sizeof(app));
    app.curl = BASE_CURL * 0.65;
    app.start_ms = now_ms();
    app.last_frame_ms = app.start_ms;

    bool start_hidden = false;
    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "--no-grab") == 0) {
            app.no_grab = true;
        } else if (strcmp(argv[i], "--hidden") == 0) {
            start_hidden = true;
        } else if (strcmp(argv[i], "--timeout") == 0 && i + 1 < argc) {
            char *arg = argv[++i];
            char *endp = NULL;
            errno = 0;
            double secs = strtod(arg, &endp);
            if (errno == 0 && endp != arg && *endp == '\0' && secs > 0.0 && isfinite(secs)) {
                app.timeout_ms = secs * 1000.0;
            }
        }
    }

    signal(SIGINT, on_signal);
    signal(SIGTERM, on_signal);
    signal(SIGHUP, on_signal);
    signal(SIGPIPE, SIG_IGN);

    app.dpy = XOpenDisplay(NULL);
    if (!app.dpy) {
        fprintf(stderr, "deskdive-pagecurl: cannot open X display\n");
        return 1;
    }
    app.screen = DefaultScreen(app.dpy);
    app.root = RootWindow(app.dpy, app.screen);
    app.atom_net_active_window = XInternAtom(app.dpy, "_NET_ACTIVE_WINDOW", False);

    if (!init_xi2(&app) || !create_overlay_window(&app)) {
        XCloseDisplay(app.dpy);
        return 1;
    }

    if (!start_hidden) {
        set_active(&app, true);
    }

    char ready_msg[128];
    snprintf(ready_msg, sizeof(ready_msg),
             "{\"event\":\"ready\",\"grabbed\":%d,\"xtest_skipped\":%d,\"no_grab\":%s}",
             app.grabbed_count, app.xtest_skipped, app.no_grab ? "true" : "false");
    emit_json(ready_msg);

    int xfd = ConnectionNumber(app.dpy);
    char inbuf[512];
    size_t inlen = 0;
    bool want_quit = false;
    bool want_reclaim = false;
    const char *reclaim_reason = "click";
    const char *close_reason = "quit";

    while (!g_stop && !want_quit && !want_reclaim) {
        double t = now_ms();
        if (app.timeout_ms > 0 && (t - app.start_ms) >= app.timeout_ms) {
            close_reason = "timeout";
            break;
        }

        struct pollfd fds[2];
        fds[0].fd = xfd;
        fds[0].events = POLLIN;
        fds[1].fd = STDIN_FILENO;
        fds[1].events = POLLIN;

        int timeout_poll = app.active ? 16 : 200;
        (void)poll(fds, 2, timeout_poll);

        if (fds[1].revents & (POLLIN | POLLHUP | POLLERR)) {
            if (!handle_stdin(&app, inbuf, &inlen, sizeof(inbuf), &want_quit, &close_reason)) {
                break;
            }
        }

        while (XPending(app.dpy) > 0) {
            XEvent ev;
            XNextEvent(app.dpy, &ev);
            if (ev.type == GenericEvent && ev.xcookie.extension == app.xi_opcode) {
                if (XGetEventData(app.dpy, &ev.xcookie)) {
                    handle_xi_event(&app, (XIDeviceEvent *)ev.xcookie.data,
                                    &want_reclaim, &reclaim_reason);
                    XFreeEventData(app.dpy, &ev.xcookie);
                }
            }
        }

        if (app.active) {
            double now = now_ms();
            double dt = fmin(0.05, fmax(0.001, (now - app.last_frame_ms) / 1000.0));
            app.last_frame_ms = now;
            app.phase += dt;

            double target_hover = app.is_hovering ? 1.0 : 0.0;
            app.hover += (target_hover - app.hover) * fmin(1.0, dt * 11.0);
            app.flash = fmax(0.0, app.flash - dt * 2.8);

            double breath = sin(app.phase * 1.9) * 2.4;
            double target_curl = (BASE_CURL + (HOVER_CURL - BASE_CURL) * app.hover) + breath;
            double accel = (target_curl - app.curl) * 180.0 - app.curl_vel * 16.0;
            app.curl_vel += accel * dt;
            app.curl += app.curl_vel * dt;
            if (app.curl < 48.0) app.curl = 48.0;
            if (app.curl > 168.0) app.curl = 168.0;

            if (app.is_hovering && (t - app.last_motion_ms) > 1200.0) {
                app.is_hovering = false;
            }
            if (app.is_hovering && app.hover > 0.04) {
                refresh_preview(&app);
            } else if (!app.is_hovering && app.preview_mapped && app.hover < 0.05) {
                destroy_preview(&app);
            }
            draw_page_curl(&app);
        }
    }

    ungrab_all(&app);
    if (app.mapped) {
        XUnmapWindow(app.dpy, app.win);
        app.mapped = false;
    }
    destroy_preview(&app);
    if (want_reclaim) {
        restore_active_window(&app);
    } else {
        clear_saved_focus(&app);
    }

    if (want_reclaim) {
        char msg[128];
        snprintf(msg, sizeof(msg),
                 "{\"event\":\"reclaim\",\"reason\":\"%s\"}", reclaim_reason);
        emit_json(msg);
    } else {
        if (g_stop) close_reason = "signal";
        char msg[128];
        snprintf(msg, sizeof(msg),
                 "{\"event\":\"closed\",\"reason\":\"%s\"}", close_reason);
        emit_json(msg);
    }

    cairo_destroy(app.cr);
    cairo_surface_destroy(app.surface);
    XDestroyWindow(app.dpy, app.win);
    XFreeColormap(app.dpy, app.cmap);
    XCloseDisplay(app.dpy);
    return 0;
}
