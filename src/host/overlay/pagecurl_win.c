/*
 * deskdive-pagecurl (Windows Win32): Translucent frosted-glass top-left
 * page-curl overlay with low-level physical input swallowing (leaving
 * DeskDive synthetic injected events untouched).
 *
 * Build (MinGW-w64 or MSVC):
 *   gcc -O2 -Wall -Wextra -mwindows -o deskdive-pagecurl.exe src/host/overlay/pagecurl_win.c -lgdi32 -luser32 -lm
 *   cl /O2 /W4 src/host/overlay/pagecurl_win.c user32.lib gdi32.lib
 *
 * Control protocol (line-delimited, LF or CRLF):
 *   stdin:  "show" | "hide" | "quit"  (EOF => immediate unhook & exit)
 *   stdout: {"event":"ready","grabbed":N,"xtest_skipped":0,"no_grab":bool}
 *           {"event":"reclaim","reason":"click"|"double_escape"}
 *           {"event":"closed","reason":"quit"|"eof"|"timeout"|"signal"}
 */

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include <windows.h>
#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif
#ifndef LLMHF_LOWER_IL_INJECTED
#define LLMHF_LOWER_IL_INJECTED 0x00000002
#endif
#ifndef LLKHF_LOWER_IL_INJECTED
#define LLKHF_LOWER_IL_INJECTED 0x00000002
#endif

#define WIN_SIZE       236
#define BASE_CURL      112.0
#define HOVER_CURL     136.0
#define DOUBLE_ESC_MS  450.0
#define TIMER_ID       1
#define TIMER_MS       16

#define WM_APP_CMD_SHOW     (WM_APP + 1)
#define WM_APP_CMD_HIDE     (WM_APP + 2)
#define WM_APP_CMD_QUIT     (WM_APP + 3)
#define WM_APP_CMD_EOF      (WM_APP + 4)
#define WM_APP_CMD_RECLAIM  (WM_APP + 5)

typedef struct {
    HWND hwnd;
    HDC mem_dc;
    HBITMAP dib;
    HBITMAP old_bmp;
    uint32_t *pixels;

    HHOOK mouse_hook;
    HHOOK kbd_hook;
    HANDLE stdin_thread;
    HWND saved_hwnd;
    bool has_preview;
    double last_preview_ms;
    uint32_t preview_px[144 * 144];

    bool no_grab;
    bool active;
    bool visible;
    bool reclaim_emitted;
    bool closing;
    const char *reclaim_reason;
    const char *close_reason;

    double curl;
    double curl_vel;
    double flash;
    double hover;
    bool is_hovering;
    double phase;
    double last_esc_ms;
    double last_nudge_ms;
    double start_ms;
    double timeout_ms;
    double last_frame_ms;
} App;

static App g_app;

static double now_ms(void) {
    LARGE_INTEGER freq, cnt;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&cnt);
    return (double)cnt.QuadPart * 1000.0 / (double)freq.QuadPart;
}

static void emit_json(const char *line) {
    fputs(line, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static bool hit_triangle(const App *app, double rx, double ry) {
    if (rx < 0.0 || ry < 0.0) return false;
    return (rx + ry) <= (app->curl * 1.12);
}

static void trigger_nudge(App *app, double impulse) {
    double t = now_ms();
    if (t - app->last_nudge_ms < 55.0) return;
    app->last_nudge_ms = t;
    app->curl_vel += impulse;
    if (app->flash + 0.78 > 1.0) app->flash = 1.0;
    else app->flash += 0.78;
}

static inline double clamp01(double v) {
    return v < 0.0 ? 0.0 : (v > 1.0 ? 1.0 : v);
}

static inline void blend_px(uint32_t *dst, double r, double g, double b, double a) {
    if (a <= 0.001) return;
    a = clamp01(a);
    double da = ((*dst >> 24) & 0xFF) / 255.0;
    double dr = ((*dst >> 16) & 0xFF) / 255.0;
    double dg = ((*dst >> 8) & 0xFF) / 255.0;
    double db = (*dst & 0xFF) / 255.0;
    /* Premultiplied alpha-over */
    double out_a = a + da * (1.0 - a);
    double out_r = r * a + dr * (1.0 - a);
    double out_g = g * a + dg * (1.0 - a);
    double out_b = b * a + db * (1.0 - a);
    uint32_t ia = (uint32_t)(clamp01(out_a) * 255.0 + 0.5);
    uint32_t ir = (uint32_t)(clamp01(out_r) * 255.0 + 0.5);
    uint32_t ig = (uint32_t)(clamp01(out_g) * 255.0 + 0.5);
    uint32_t ib = (uint32_t)(clamp01(out_b) * 255.0 + 0.5);
    *dst = (ia << 24) | (ir << 16) | (ig << 8) | ib;
}

static double seg_dist(double px, double py, double x1, double y1, double x2, double y2) {
    double dx = x2 - x1, dy = y2 - y1;
    double len2 = dx * dx + dy * dy;
    if (len2 < 1e-9) return hypot(px - x1, py - y1);
    double t = ((px - x1) * dx + (py - y1) * dy) / len2;
    t = clamp01(t);
    return hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

static void render_page_curl(App *app) {
    if (!app->pixels || !app->hwnd) return;
    memset(app->pixels, 0, (size_t)WIN_SIZE * WIN_SIZE * sizeof(uint32_t));

    double s = app->curl;
    double h = app->hover;
    double f = app->flash;
    double belly = s * (0.065 + 0.025 * h + 0.015 * f);
    double tip = s * (0.56 + 0.06 * h + 0.03 * f);
    double sh_spread = 22.0 + 10.0 * h + 6.0 * f;
    double ix = s * 0.24, iy = s * 0.24, ir = 11.0 + 1.5 * h;
    double bw = 2.6, bh = 8.4, bgap = 2.6;

    for (int y = 0; y < WIN_SIZE; ++y) {
        double py = y + 0.5;
        for (int x = 0; x < WIN_SIZE; ++x) {
            double px = x + 0.5;
            uint32_t *dst = &app->pixels[y * WIN_SIZE + x];
            double u = px + py;

            /* Approximate organic curved crease distance from diagonal x+y=s */
            double t_diag = clamp01((px - py) / (s > 1.0 ? s : 1.0) * 0.5 + 0.5);
            double arch = 4.0 * t_diag * (1.0 - t_diag);
            double crease = s - belly * 0.35 * arch;

            /* 1) Revealed frosted obsidian corner */
            if (u < crease + 1.2) {
                double cov = clamp01((crease - u) * 0.9 + 0.5);
                double d = hypot(px - s * 0.16, py - s * 0.16) / (s * 0.92);
                d = clamp01(d);
                double r = 0.10 + 0.16 * f - (0.06 + 0.16 * f) * d;
                double g = 0.13 + 0.24 * f - (0.08 + 0.24 * f) * d;
                double b = 0.22 + 0.26 * f - (0.13 + 0.26 * f) * d;
                double a = 0.72 + 0.12 * h - 0.32 * d;
                blend_px(dst, r, g, b, a * cov);

                if (app->has_preview && h > 0.04) {
                    double max_dim = s > 1.0 ? s : 1.0;
                    int sx = (int)(px * 144.0 / max_dim);
                    int sy = (int)(py * 144.0 / max_dim);
                    if (sx >= 0 && sx < 144 && sy >= 0 && sy < 144) {
                        uint32_t p = app->preview_px[sy * 144 + sx];
                        double pr = (double)((p >> 16) & 0xffU) / 255.0;
                        double pg = (double)((p >> 8) & 0xffU) / 255.0;
                        double pb = (double)(p & 0xffU) / 255.0;
                        blend_px(dst, pr, pg, pb, fmin(0.88, h * 0.88) * cov);
                    }
                }

                /* Cool ambient radial glow */
                double gd = clamp01(hypot(px, py) / (s * 0.78));
                blend_px(dst, 0.45, 0.74, 1.0, (0.20 + 0.22 * h + 0.30 * f) * (1.0 - gd) * cov);

                /* Crisp top/left hairline */
                if ((px < 1.5 && py < s - 1.5) || (py < 1.5 && px < s - 1.5)) {
                    blend_px(dst, 0.75, 0.88, 1.0, (0.34 + 0.25 * h + 0.30 * f) * cov);
                }

                /* Pause / reclaim glyph */
                double cd = hypot(px - ix, py - iy);
                if (cd < ir + 1.0) {
                    double c_cov = clamp01(ir - cd + 0.5);
                    blend_px(dst, 1.0, 1.0, 1.0, (0.10 + 0.10 * h + 0.14 * f) * c_cov);
                    double ring = 1.0 - fabs(cd - ir);
                    if (ring > 0.0) {
                        blend_px(dst, 1.0, 1.0, 1.0, (0.42 + 0.32 * h + 0.24 * f) * clamp01(ring));
                    }
                }
                bool in_bar1 = fabs(px - (ix - bgap)) <= bw * 0.5 && fabs(py - iy) <= bh * 0.5;
                bool in_bar2 = fabs(px - (ix + bgap)) <= bw * 0.5 && fabs(py - iy) <= bh * 0.5;
                if (in_bar1 || in_bar2) {
                    blend_px(dst, 1.0, 1.0, 1.0, 0.82 + 0.16 * h);
                }
            }

            /* 2) Soft cast shadow outside the crease */
            if (u >= crease && u <= crease + sh_spread) {
                double sd = clamp01((u - crease) / sh_spread);
                double sa = (0.36 + 0.10 * h) * (1.0 - sd) * (1.0 - sd);
                blend_px(dst, 0.02, 0.04, 0.08, sa);
            }

            /* 3) Curled frosted glass-vellum flap */
            double flap_max = crease + (tip * 2.0 - s) * 0.55 * arch;
            double dist_tip = hypot(px - tip, py - tip);
            bool in_flap_band = (u >= crease - 1.0 && u <= flap_max + 1.0 && px >= 0 && py >= 0);
            if (in_flap_band) {
                double span = flap_max - crease;
                double ft = span > 1.0 ? clamp01((u - crease) / span) : 0.0;
                double e_in = clamp01((u - crease) * 0.85 + 0.5);
                double e_out = clamp01((flap_max - u) * 0.85 + 0.5);
                double fcov = e_in * e_out;

                /* Cylinder gradient */
                double r = 0.58 + 0.39 * sin(ft * M_PI * 0.78);
                double g = 0.66 + 0.32 * sin(ft * M_PI * 0.78);
                double b = 0.80 + 0.20 * sin(ft * M_PI * 0.78);
                double a = (0.44 + 0.24 * sin(ft * M_PI) + 0.10 * h);
                if (ft > 0.75) {
                    r += 0.12 * f;
                    g += 0.10 * f;
                    a += 0.14 * f;
                }
                blend_px(dst, r, g, b, a * fcov);

                /* Diagonal sheen */
                double d_sheen = seg_dist(px, py, s * 0.84, s * 0.06, s * 0.06, s * 0.84);
                if (d_sheen < 1.6) {
                    blend_px(dst, 1.0, 1.0, 1.0, (0.36 + 0.20 * h + 0.22 * f) * (1.0 - d_sheen / 1.6) * fcov);
                }

                /* Rim stroke */
                if (fabs(u - crease) < 1.1 || fabs(u - flap_max) < 1.15) {
                    blend_px(dst, 0.95 - 0.12 * f, 0.97, 1.0, (0.64 + 0.24 * h + 0.16 * f));
                }
            }

            /* Accent bead at curl tip */
            double bead_d = hypot(px - (tip - 3.5), py - (tip - 3.5));
            double bead_r = 2.0 + 0.8 * h + 1.0 * f;
            if (bead_d < bead_r + 1.0 && dist_tip < s * 0.5) {
                blend_px(dst, 0.48, 0.78, 1.0, (0.55 + 0.30 * h + 0.30 * f) * clamp01(bead_r - bead_d + 0.5));
            }
        }
    }

    POINT pt_src = {0, 0};
    POINT pt_dst = {0, 0};
    SIZE sz = {WIN_SIZE, WIN_SIZE};
    BLENDFUNCTION bf = {AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
    UpdateLayeredWindow(app->hwnd, NULL, &pt_dst, &sz, app->mem_dc, &pt_src, 0, &bf, ULW_ALPHA);
}

static void unhook_all(App *app) {
    if (app->mouse_hook) {
        UnhookWindowsHookEx(app->mouse_hook);
        app->mouse_hook = NULL;
    }
    if (app->kbd_hook) {
        UnhookWindowsHookEx(app->kbd_hook);
        app->kbd_hook = NULL;
    }
}

static LRESULT CALLBACK low_level_mouse_proc(int nCode, WPARAM wParam, LPARAM lParam) {
    if (nCode == HC_ACTION && g_app.active) {
        const MSLLHOOKSTRUCT *ms = (const MSLLHOOKSTRUCT *)lParam;
        /* Pass through DeskDive synthetic injected events. */
        if (ms->flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED)) {
            return CallNextHookEx(g_app.mouse_hook, nCode, wParam, lParam);
        }
        bool inside = hit_triangle(&g_app, (double)ms->pt.x, (double)ms->pt.y);
        if (wParam == WM_MOUSEMOVE) {
            g_app.is_hovering = inside;
            if (!inside) trigger_nudge(&g_app, 28.0);
            return 1;
        }
        if (wParam == WM_LBUTTONDOWN) {
            if (inside) {
                if (!g_app.reclaim_emitted) {
                    g_app.reclaim_emitted = true;
                    g_app.reclaim_reason = "click";
                    PostMessage(g_app.hwnd, WM_APP_CMD_RECLAIM, 0, 0);
                }
                return 1;
            }
            trigger_nudge(&g_app, 180.0);
            return 1;
        }
        trigger_nudge(&g_app, 120.0);
        return 1;
    }
    return CallNextHookEx(g_app.mouse_hook, nCode, wParam, lParam);
}

static LRESULT CALLBACK low_level_kbd_proc(int nCode, WPARAM wParam, LPARAM lParam) {
    if (nCode == HC_ACTION && g_app.active) {
        const KBDLLHOOKSTRUCT *ks = (const KBDLLHOOKSTRUCT *)lParam;
        /* Pass through DeskDive synthetic injected events. */
        if (ks->flags & (LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED)) {
            return CallNextHookEx(g_app.kbd_hook, nCode, wParam, lParam);
        }
        if (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN) {
            if (ks->vkCode == VK_ESCAPE) {
                double t = now_ms();
                if (g_app.last_esc_ms > 0.0 && (t - g_app.last_esc_ms) <= DOUBLE_ESC_MS) {
                    if (!g_app.reclaim_emitted) {
                        g_app.reclaim_emitted = true;
                        g_app.reclaim_reason = "double_escape";
                        PostMessage(g_app.hwnd, WM_APP_CMD_RECLAIM, 0, 0);
                    }
                    return 1;
                }
                g_app.last_esc_ms = t;
            }
            trigger_nudge(&g_app, 165.0);
        }
        return 1;
    }
    return CallNextHookEx(g_app.kbd_hook, nCode, wParam, lParam);
}

static void install_hooks(App *app) {
    if (app->no_grab) return;
    HINSTANCE hinst = GetModuleHandle(NULL);
    if (!app->mouse_hook) {
        app->mouse_hook = SetWindowsHookEx(WH_MOUSE_LL, low_level_mouse_proc, hinst, 0);
    }
    if (!app->kbd_hook) {
        app->kbd_hook = SetWindowsHookEx(WH_KEYBOARD_LL, low_level_kbd_proc, hinst, 0);
    }
}

static void save_foreground_window(App *app) {
    HWND fg = GetForegroundWindow();
    app->saved_hwnd = (fg && fg != app->hwnd) ? fg : NULL;
}

static void restore_foreground_window(App *app) {
    HWND target = app->saved_hwnd;
    app->saved_hwnd = NULL;
    if (target && IsWindow(target)) {
        if (IsIconic(target)) {
            ShowWindow(target, SW_RESTORE);
        }
        SetForegroundWindow(target);
    }
}

static void refresh_preview_win(App *app) {
    if (!app->saved_hwnd || !IsWindow(app->saved_hwnd) || IsIconic(app->saved_hwnd)) {
        app->has_preview = false;
        return;
    }
    double t = now_ms();
    if (app->has_preview && (t - app->last_preview_ms) < 120.0) return;
    app->last_preview_ms = t;

    RECT rc;
    if (!GetClientRect(app->saved_hwnd, &rc)) return;
    int w = rc.right - rc.left;
    int h = rc.bottom - rc.top;
    if (w <= 0 || h <= 0) return;

    HDC src_dc = CreateCompatibleDC(NULL);
    if (!src_dc) return;
    HBITMAP src_bmp = CreateCompatibleBitmap(app->mem_dc, w, h);
    if (!src_bmp) { DeleteDC(src_dc); return; }
    HBITMAP old_src = (HBITMAP)SelectObject(src_dc, src_bmp);

    BOOL ok = PrintWindow(app->saved_hwnd, src_dc, 2 /* PW_RENDERFULLCONTENT */);
    if (!ok) {
        HDC win_dc = GetDC(app->saved_hwnd);
        if (win_dc) {
            ok = BitBlt(src_dc, 0, 0, w, h, win_dc, 0, 0, SRCCOPY);
            ReleaseDC(app->saved_hwnd, win_dc);
        }
    }

    if (ok) {
        BITMAPINFO pbmi;
        memset(&pbmi, 0, sizeof(pbmi));
        pbmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        pbmi.bmiHeader.biWidth = 144;
        pbmi.bmiHeader.biHeight = -144;
        pbmi.bmiHeader.biPlanes = 1;
        pbmi.bmiHeader.biBitCount = 32;
        pbmi.bmiHeader.biCompression = BI_RGB;
        HDC dst_dc = CreateCompatibleDC(NULL);
        if (dst_dc) {
            uint32_t *bits = NULL;
            HBITMAP dst_bmp = CreateDIBSection(dst_dc, &pbmi, DIB_RGB_COLORS, (void **)&bits, NULL, 0);
            if (dst_bmp && bits) {
                HBITMAP old_dst = (HBITMAP)SelectObject(dst_dc, dst_bmp);
                SetStretchBltMode(dst_dc, HALFTONE);
                StretchBlt(dst_dc, 0, 0, 144, 144, src_dc, 0, 0, w, h, SRCCOPY);
                memcpy(app->preview_px, bits, sizeof(app->preview_px));
                app->has_preview = true;
                SelectObject(dst_dc, old_dst);
            }
            if (dst_bmp) DeleteObject(dst_bmp);
            DeleteDC(dst_dc);
        }
    }

    SelectObject(src_dc, old_src);
    DeleteObject(src_bmp);
    DeleteDC(src_dc);
}

static void set_active(App *app, bool active) {
    if (active == app->active) return;
    app->active = active;
    if (active) {
        save_foreground_window(app);
        app->is_hovering = false;
        app->hover = 0.0;
        app->last_esc_ms = 0.0;
        app->last_nudge_ms = 0.0;
        app->curl = BASE_CURL * 0.65;
        app->curl_vel = 420.0;
        app->flash = 0.55;
        app->last_frame_ms = now_ms();
        if (!app->visible) {
            ShowWindow(app->hwnd, SW_SHOWNOACTIVATE);
            SetWindowPos(app->hwnd, HWND_TOPMOST, 0, 0, WIN_SIZE, WIN_SIZE,
                         SWP_NOACTIVATE | SWP_SHOWWINDOW);
            app->visible = true;
        }
        install_hooks(app);
        render_page_curl(app);
    } else {
        unhook_all(app);
        app->is_hovering = false;
        app->hover = 0.0;
        app->flash = 0.0;
        app->last_esc_ms = 0.0;
        if (app->visible) {
            ShowWindow(app->hwnd, SW_HIDE);
            app->visible = false;
        }
        app->has_preview = false;
        app->last_preview_ms = 0.0;
        restore_foreground_window(app);
    }
}

static void finish_app(App *app, bool reclaim, const char *reason) {
    if (app->closing) return;
    app->closing = true;
    unhook_all(app);
    if (app->visible && app->hwnd) {
        ShowWindow(app->hwnd, SW_HIDE);
        app->visible = false;
    }
    restore_foreground_window(app);
    char msg[128];
    if (reclaim) {
        snprintf(msg, sizeof(msg), "{\"event\":\"reclaim\",\"reason\":\"%s\"}", reason);
    } else {
        snprintf(msg, sizeof(msg), "{\"event\":\"closed\",\"reason\":\"%s\"}", reason);
    }
    emit_json(msg);
    PostQuitMessage(0);
}

static DWORD WINAPI stdin_reader_thread(LPVOID param) {
    HWND hwnd = (HWND)param;
    char line[512];
    size_t len = 0;
    bool discarding = false;
    int ch;
    while ((ch = fgetc(stdin)) != EOF) {
        if (ch == '\n') {
            if (!discarding) {
                while (len > 0 && line[len - 1] == '\r') len--;
                line[len] = '\0';
                if (strcmp(line, "show") == 0) PostMessage(hwnd, WM_APP_CMD_SHOW, 0, 0);
                else if (strcmp(line, "hide") == 0) PostMessage(hwnd, WM_APP_CMD_HIDE, 0, 0);
                else if (strcmp(line, "quit") == 0) {
                    PostMessage(hwnd, WM_APP_CMD_QUIT, 0, 0);
                    return 0;
                }
            }
            len = 0;
            discarding = false;
        } else if (!discarding) {
            if (len + 1 < sizeof(line)) {
                line[len++] = (char)ch;
            } else {
                discarding = true;
                len = 0;
            }
        }
    }
    PostMessage(hwnd, WM_APP_CMD_EOF, 0, 0);
    return 0;
}

static LRESULT CALLBACK wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_TIMER: {
            double now = now_ms();
            if (g_app.timeout_ms > 0.0 && (now - g_app.start_ms) >= g_app.timeout_ms) {
                finish_app(&g_app, false, "timeout");
                return 0;
            }
            if (g_app.active) {
                double dt = (now - g_app.last_frame_ms) / 1000.0;
                if (dt < 0.001) dt = 0.001;
                if (dt > 0.05) dt = 0.05;
                g_app.last_frame_ms = now;
                g_app.phase += dt;
                double target_hover = g_app.is_hovering ? 1.0 : 0.0;
                double blend = dt * 11.0;
                if (blend > 1.0) blend = 1.0;
                g_app.hover += (target_hover - g_app.hover) * blend;
                g_app.flash -= dt * 2.8;
                if (g_app.flash < 0.0) g_app.flash = 0.0;
                double breath = sin(g_app.phase * 1.9) * 2.4;
                double target_curl = (BASE_CURL + (HOVER_CURL - BASE_CURL) * g_app.hover) + breath;
                double accel = (target_curl - g_app.curl) * 180.0 - g_app.curl_vel * 16.0;
                g_app.curl_vel += accel * dt;
                g_app.curl += g_app.curl_vel * dt;
                if (g_app.curl < 48.0) g_app.curl = 48.0;
                if (g_app.curl > 168.0) g_app.curl = 168.0;
                if (g_app.is_hovering && g_app.hover > 0.04) {
                    refresh_preview_win(&g_app);
                }
                render_page_curl(&g_app);
            }
            return 0;
        }
        case WM_APP_CMD_SHOW:
            set_active(&g_app, true);
            return 0;
        case WM_APP_CMD_HIDE:
            set_active(&g_app, false);
            return 0;
        case WM_APP_CMD_QUIT:
            finish_app(&g_app, false, "quit");
            return 0;
        case WM_APP_CMD_EOF:
            finish_app(&g_app, false, "eof");
            return 0;
        case WM_APP_CMD_RECLAIM:
            finish_app(&g_app, true, g_app.reclaim_reason ? g_app.reclaim_reason : "click");
            return 0;
        case WM_DESTROY:
            finish_app(&g_app, false, "signal");
            return 0;
        default:
            return DefWindowProc(hwnd, msg, wp, lp);
    }
}

static BOOL WINAPI console_ctrl_handler(DWORD type) {
    (void)type;
    if (g_app.hwnd) PostMessage(g_app.hwnd, WM_DESTROY, 0, 0);
    return TRUE;
}

int main(int argc, char **argv) {
    memset(&g_app, 0, sizeof(g_app));
    g_app.curl = BASE_CURL * 0.65;
    g_app.start_ms = now_ms();
    g_app.last_frame_ms = g_app.start_ms;

    bool start_hidden = false;
    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "--no-grab") == 0) {
            g_app.no_grab = true;
        } else if (strcmp(argv[i], "--hidden") == 0) {
            start_hidden = true;
        } else if (strcmp(argv[i], "--timeout") == 0 && i + 1 < argc) {
            char *end = NULL;
            errno = 0;
            double secs = strtod(argv[++i], &end);
            if (errno != 0 || end == argv[i] || *end != '\0' || !isfinite(secs) || secs < 0.0) {
                fprintf(stderr, "deskdive-pagecurl: invalid --timeout value: %s\n", argv[i]);
                return 2;
            }
            g_app.timeout_ms = secs * 1000.0;
        }
    }

    SetConsoleCtrlHandler(console_ctrl_handler, TRUE);

    HINSTANCE hinst = GetModuleHandle(NULL);
    WNDCLASSEX wc;
    memset(&wc, 0, sizeof(wc));
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = wnd_proc;
    wc.hInstance = hinst;
    wc.lpszClassName = "DeskDivePageCurlOverlay";
    if (!RegisterClassEx(&wc)) return 1;

    g_app.hwnd = CreateWindowEx(
        WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT,
        wc.lpszClassName, "deskdive-pagecurl",
        WS_POPUP, 0, 0, WIN_SIZE, WIN_SIZE,
        NULL, NULL, hinst, NULL);
    if (!g_app.hwnd) return 1;
    /* Exclude overlay from desktop capture so Agent screenshots stay clean. */
    SetWindowDisplayAffinity(g_app.hwnd, 0x00000011 /* WDA_EXCLUDEFROMCAPTURE */);

    HDC screen_dc = GetDC(NULL);
    g_app.mem_dc = CreateCompatibleDC(screen_dc);
    ReleaseDC(NULL, screen_dc);

    BITMAPINFO bmi;
    memset(&bmi, 0, sizeof(bmi));
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = WIN_SIZE;
    bmi.bmiHeader.biHeight = -WIN_SIZE; /* top-down DIB */
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    g_app.dib = CreateDIBSection(g_app.mem_dc, &bmi, DIB_RGB_COLORS, (void **)&g_app.pixels, NULL, 0);
    if (!g_app.dib || !g_app.pixels) return 1;
    g_app.old_bmp = (HBITMAP)SelectObject(g_app.mem_dc, g_app.dib);

    if (!start_hidden) {
        set_active(&g_app, true);
    }

    int grabbed = 0;
    if (g_app.mouse_hook) grabbed++;
    if (g_app.kbd_hook) grabbed++;
    char ready_msg[128];
    snprintf(ready_msg, sizeof(ready_msg),
             "{\"event\":\"ready\",\"grabbed\":%d,\"xtest_skipped\":0,\"no_grab\":%s}",
             grabbed, g_app.no_grab ? "true" : "false");
    emit_json(ready_msg);

    g_app.stdin_thread = CreateThread(NULL, 0, stdin_reader_thread, g_app.hwnd, 0, NULL);
    SetTimer(g_app.hwnd, TIMER_ID, TIMER_MS, NULL);

    MSG msg;
    while (GetMessage(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessage(&msg);
    }

    KillTimer(g_app.hwnd, TIMER_ID);
    unhook_all(&g_app);
    if (g_app.old_bmp) SelectObject(g_app.mem_dc, g_app.old_bmp);
    if (g_app.dib) DeleteObject(g_app.dib);
    if (g_app.mem_dc) DeleteDC(g_app.mem_dc);
    if (g_app.hwnd) DestroyWindow(g_app.hwnd);
    return 0;
}
