/*
 * openscribe-inputd.c — Minimal zero-dependency Linux evdev + uinput passthrough
 * hotkey interceptor and virtual keyboard text injector for OpenScribe.
 *
 * Build (<80 ms, zero external dependencies):
 *   gcc -O2 -Wall -Wextra -o dist/openscribe-inputd native/inputd/openscribe-inputd.c
 *
 * Design highlights:
 *   - Grabs keyboard evdev nodes safely (EVIOCGKEY idle check, skips EBUSY devices
 *     already grabbed by KMonad/keyd, ignores its own virtual keyboard, watches
 *     /dev/input via inotify for hotplug).
 *   - Forwards Super down immediately so bare Super tap and Super+Click remain native.
 *   - On Super+V down: swallows V, injects inert KEY_F24 tap + synthetic Super up
 *     (preventing GNOME <Super>v tray AND Activities Overview AND stuck Super modifiers!).
 *   - Dynamically swallows Escape (configurable stop_key) ONLY while hands-free mode is active.
 *   - Types committed UTF-8 ASCII text through the same unified uinput device.
 */

#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <linux/uinput.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/inotify.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#define OPENSCRIBE_VENDOR  0x1D6B
#define OPENSCRIBE_PRODUCT 0x05C1
#define MAX_KBDS 32
#define LINE_BUF_SIZE 65536

#define BITS_PER_LONG (sizeof(long) * 8)
#define NBITS(x) ((((x) - 1) / BITS_PER_LONG) + 1)
#define TEST_BIT(bit, array) ((array[(bit) / BITS_PER_LONG] >> ((bit) % BITS_PER_LONG)) & 1UL)

typedef struct {
    int fd;
    char path[300];
    char name[128];
} KbdDevice;

static volatile sig_atomic_t g_running = 1;
static int g_uinput_fd = -1;
static int g_server_fd = -1;
static int g_client_fd = -1;
static int g_inotify_fd = -1;
static char g_socket_path[108] = {0};

static KbdDevice g_kbds[MAX_KBDS];
static int g_kbd_count = 0;
static char g_denied_names[MAX_KBDS][128];
static int g_denied_count = 0;

/* Configurable binding state (updated dynamically via JSON IPC) */
static int g_mod_primary = KEY_LEFTMETA;
static int g_mod_secondary = KEY_RIGHTMETA;
static int g_trigger_key = KEY_V;
static int g_stop_key = KEY_ESC;
static bool g_grab_escape = false;

/* Live virtual/physical modifier tracking */
static bool g_phys_mod_primary = false;
static bool g_phys_mod_secondary = false;
static bool g_virt_mod_suppressed = false;
static bool g_trigger_swallowed = false;
static bool g_stop_swallowed = false;

static void handle_signal(int sig) {
    (void)sig;
    g_running = 0;
}

static bool is_mod_key(int code) {
    return code == g_mod_primary || (g_mod_secondary > 0 && code == g_mod_secondary);
}

static bool any_phys_mod_down(void) {
    return g_phys_mod_primary || g_phys_mod_secondary;
}

static void uinput_emit(uint16_t type, uint16_t code, int32_t value) {
    if (g_uinput_fd < 0) return;
    struct input_event ev;
    memset(&ev, 0, sizeof(ev));
    ev.type = type;
    ev.code = code;
    ev.value = value;
    if (write(g_uinput_fd, &ev, sizeof(ev)) < 0) {
        /* ignore transient write errors */
    }
}

static void uinput_syn(void) {
    uinput_emit(EV_SYN, SYN_REPORT, 0);
}

static void uinput_key_event(uint16_t code, int32_t value) {
    uinput_emit(EV_KEY, code, value);
    uinput_syn();
}

static void send_client_json(const char *json_line) {
    if (g_client_fd < 0) return;
    size_t len = strlen(json_line);
    ssize_t n = send(g_client_fd, json_line, len, MSG_NOSIGNAL);
    if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK) {
        close(g_client_fd);
        g_client_fd = -1;
        g_grab_escape = false;
    }
}

static int setup_uinput(void) {
    int fd = open("/dev/uinput", O_WRONLY | O_NONBLOCK);
    if (fd < 0) {
        fprintf(stderr, "[inputd] Failed to open /dev/uinput: %s\n", strerror(errno));
        return -1;
    }

    if (ioctl(fd, UI_SET_EVBIT, EV_KEY) < 0 || ioctl(fd, UI_SET_EVBIT, EV_SYN) < 0) {
        fprintf(stderr, "[inputd] UI_SET_EVBIT failed: %s\n", strerror(errno));
        close(fd);
        return -1;
    }

    for (int code = 1; code < 248; code++) {
        ioctl(fd, UI_SET_KEYBIT, code);
    }

    struct uinput_setup usetup;
    memset(&usetup, 0, sizeof(usetup));
    usetup.id.bustype = BUS_USB;
    usetup.id.vendor = OPENSCRIBE_VENDOR;
    usetup.id.product = OPENSCRIBE_PRODUCT;
    usetup.id.version = 1;
    snprintf(usetup.name, UINPUT_MAX_NAME_SIZE, "OpenScribe Virtual Keyboard");

    if (ioctl(fd, UI_DEV_SETUP, &usetup) < 0 || ioctl(fd, UI_DEV_CREATE) < 0) {
        fprintf(stderr, "[inputd] UI_DEV_CREATE failed: %s\n", strerror(errno));
        close(fd);
        return -1;
    }

    /* Give udev/libinput a brief moment to attach the virtual keyboard */
    usleep(80000);
    return fd;
}

static bool is_keyboard_device(int fd, struct input_id *out_id, char *name_buf, size_t name_len) {
    struct input_id id;
    memset(&id, 0, sizeof(id));
    if (ioctl(fd, EVIOCGID, &id) < 0) return false;
    if (id.vendor == OPENSCRIBE_VENDOR && id.product == OPENSCRIBE_PRODUCT) {
        return false; /* Never grab our own virtual keyboard */
    }
    if (out_id) *out_id = id;

    if (ioctl(fd, EVIOCGNAME(name_len), name_buf) < 0) {
        snprintf(name_buf, name_len, "unknown");
    }

    unsigned long ev_bits[NBITS(EV_MAX)] = {0};
    unsigned long key_bits[NBITS(KEY_MAX)] = {0};
    if (ioctl(fd, EVIOCGBIT(0, sizeof(ev_bits)), ev_bits) < 0) return false;
    if (!TEST_BIT(EV_KEY, ev_bits)) return false;
    if (ioctl(fd, EVIOCGBIT(EV_KEY, sizeof(key_bits)), key_bits) < 0) return false;

    /* Must look like a real typing keyboard (has A, V, ENTER, ESC) */
    return TEST_BIT(KEY_A, key_bits) && TEST_BIT(KEY_V, key_bits) &&
           TEST_BIT(KEY_ENTER, key_bits) && TEST_BIT(KEY_ESC, key_bits);
}

static void wait_until_keys_released(int fd) {
    unsigned long key_state[NBITS(KEY_MAX)];
    for (int attempt = 0; attempt < 30; attempt++) {
        memset(key_state, 0, sizeof(key_state));
        if (ioctl(fd, EVIOCGKEY(sizeof(key_state)), key_state) < 0) return;
        bool any_down = false;
        for (size_t i = 0; i < NBITS(KEY_MAX); i++) {
            if (key_state[i] != 0) {
                any_down = true;
                break;
            }
        }
        if (!any_down) return;
        usleep(10000);
    }
}

static bool already_tracking_path(const char *path) {
    for (int i = 0; i < g_kbd_count; i++) {
        if (strcmp(g_kbds[i].path, path) == 0) return true;
    }
    return false;
}

static bool sysfs_bitmask_has_key(const char *cap_line, int keycode) {
    /* Linux sysfs capabilities/key prints space-separated hex ulong words, MSB word first. */
    unsigned long words[32] = {0};
    int count = 0;
    const char *p = cap_line;
    while (*p && count < 32) {
        while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
        if (!*p) break;
        char *end = NULL;
        unsigned long w = strtoul(p, &end, 16);
        if (end == p) break;
        words[count++] = w;
        p = end;
    }
    int word_idx = keycode / (int)BITS_PER_LONG;
    int bit_idx = keycode % (int)BITS_PER_LONG;
    if (word_idx >= count) return false;
    unsigned long target = words[count - 1 - word_idx];
    return ((target >> bit_idx) & 1UL) != 0;
}

static bool read_sysfs_kbd_info(const char *ev_name, char *name_out, size_t name_len) {
    char cap_path[320];
    snprintf(cap_path, sizeof(cap_path), "/sys/class/input/%s/device/capabilities/key", ev_name);
    FILE *cf = fopen(cap_path, "r");
    if (!cf) return false;
    char cap_line[512] = {0};
    bool ok = fgets(cap_line, sizeof(cap_line), cf) != NULL;
    fclose(cf);
    if (!ok) return false;

    /* Exact same typing-keyboard criterion as is_keyboard_device: has A, V, ENTER, ESC */
    if (!sysfs_bitmask_has_key(cap_line, KEY_A) || !sysfs_bitmask_has_key(cap_line, KEY_V) ||
        !sysfs_bitmask_has_key(cap_line, KEY_ENTER) || !sysfs_bitmask_has_key(cap_line, KEY_ESC)) {
        return false;
    }

    char name_path[320];
    snprintf(name_path, sizeof(name_path), "/sys/class/input/%s/device/name", ev_name);
    FILE *nf = fopen(name_path, "r");
    if (!nf) return false;
    if (!fgets(name_out, (int)name_len, nf)) {
        fclose(nf);
        return false;
    }
    fclose(nf);
    size_t len = strlen(name_out);
    while (len > 0 && (name_out[len - 1] == '\n' || name_out[len - 1] == '\r')) {
        name_out[--len] = '\0';
    }
    if (strcmp(name_out, "OpenScribe Virtual Keyboard") == 0) return false;
    return len > 0;
}

static void record_denied_keyboard(const char *name) {
    if (g_denied_count >= MAX_KBDS) return;
    for (int i = 0; i < g_denied_count; i++) {
        if (strcmp(g_denied_names[i], name) == 0) return;
    }
    snprintf(g_denied_names[g_denied_count++], 128, "%s", name);
}

static void try_add_keyboard(const char *ev_name, const char *path, bool dry_probe) {
    if (g_kbd_count >= MAX_KBDS || already_tracking_path(path)) return;

    int fd = open(path, O_RDONLY | O_NONBLOCK);
    if (fd < 0) {
        if (errno == EACCES) {
            char sys_name[128] = {0};
            if (read_sysfs_kbd_info(ev_name, sys_name, sizeof(sys_name))) {
                record_denied_keyboard(sys_name);
                if (dry_probe) {
                    printf("  [permission denied] %s — %s\n", path, sys_name);
                }
            }
        }
        return;
    }

    char name[128] = {0};
    if (!is_keyboard_device(fd, NULL, name, sizeof(name))) {
        close(fd);
        return;
    }

    if (dry_probe) {
        printf("  [accessible] %s — %s\n", path, name);
        close(fd);
        return;
    }

    wait_until_keys_released(fd);
    if (ioctl(fd, EVIOCGRAB, 1) < 0) {
        if (errno == EBUSY) {
            fprintf(stderr, "[inputd] Skipping %s (%s): already grabbed (e.g. KMonad/keyd)\n", path, name);
        } else {
            fprintf(stderr, "[inputd] Failed to grab %s (%s): %s\n", path, name, strerror(errno));
        }
        close(fd);
        return;
    }

    KbdDevice *dev = &g_kbds[g_kbd_count++];
    dev->fd = fd;
    snprintf(dev->path, sizeof(dev->path), "%s", path);
    snprintf(dev->name, sizeof(dev->name), "%s", name);
    fprintf(stderr, "[inputd] Grabbed keyboard: %s (%s)\n", dev->path, dev->name);
}

static void scan_keyboards(bool dry_probe) {
    g_denied_count = 0;
    DIR *dir = opendir("/dev/input");
    if (!dir) return;
    struct dirent *ent;
    while ((ent = readdir(dir)) != NULL) {
        if (strncmp(ent->d_name, "event", 5) != 0) continue;
        char full[300];
        snprintf(full, sizeof(full), "/dev/input/%s", ent->d_name);
        try_add_keyboard(ent->d_name, full, dry_probe);
    }
    closedir(dir);
}

static void append_json_escaped(char *buf, size_t buf_size, size_t *pos, const char *s) {
    if (*pos + 2 >= buf_size) return;
    buf[(*pos)++] = '"';
    for (; *s && *pos + 3 < buf_size; s++) {
        if (*s == '"' || *s == '\\') buf[(*pos)++] = '\\';
        buf[(*pos)++] = *s;
    }
    buf[(*pos)++] = '"';
    buf[*pos] = '\0';
}

static void send_hello_json(void) {
    char buf[4096];
    size_t pos = (size_t)snprintf(buf, sizeof(buf),
        "{\"type\":\"hello\",\"grabbed\":%d,\"denied\":%d,\"grabbed_names\":[",
        g_kbd_count, g_denied_count);
    for (int i = 0; i < g_kbd_count && pos + 8 < sizeof(buf); i++) {
        if (i > 0) buf[pos++] = ',';
        append_json_escaped(buf, sizeof(buf), &pos, g_kbds[i].name);
    }
    pos += (size_t)snprintf(buf + pos, sizeof(buf) - pos, "],\"denied_names\":[");
    for (int i = 0; i < g_denied_count && pos + 8 < sizeof(buf); i++) {
        if (i > 0) buf[pos++] = ',';
        append_json_escaped(buf, sizeof(buf), &pos, g_denied_names[i]);
    }
    snprintf(buf + pos, sizeof(buf) - pos, "]}\n");
    send_client_json(buf);
}

static void remove_keyboard_at(int idx) {
    if (idx < 0 || idx >= g_kbd_count) return;
    fprintf(stderr, "[inputd] Detached keyboard: %s (%s)\n", g_kbds[idx].path, g_kbds[idx].name);
    ioctl(g_kbds[idx].fd, EVIOCGRAB, 0);
    close(g_kbds[idx].fd);
    g_kbds[idx] = g_kbds[g_kbd_count - 1];
    g_kbd_count--;
}

/* Suppress GNOME Activities Overview + release virtual Super modifier cleanly */
static void suppress_virtual_modifier(void) {
    if (g_virt_mod_suppressed) return;
    /* KEY_F24 is verified inert in xkeyboard-config (unlike F20..F23!) */
    uinput_key_event(KEY_F24, 1);
    uinput_key_event(KEY_F24, 0);
    if (g_phys_mod_primary) uinput_key_event((uint16_t)g_mod_primary, 0);
    if (g_phys_mod_secondary && g_mod_secondary > 0) uinput_key_event((uint16_t)g_mod_secondary, 0);
    g_virt_mod_suppressed = true;
}

static void process_input_event(const struct input_event *ev) {
    if (ev->type != EV_KEY) {
        uinput_emit(ev->type, ev->code, ev->value);
        return;
    }

    int code = ev->code;
    int val = ev->value; /* 0 = up, 1 = down, 2 = repeat */

    /* 1. Track configured modifier key (e.g. Super) */
    if (is_mod_key(code)) {
        if (val == 1) {
            if (code == g_mod_primary) g_phys_mod_primary = true;
            else g_phys_mod_secondary = true;
            if (!g_virt_mod_suppressed) {
                uinput_emit(EV_KEY, (uint16_t)code, 1);
                uinput_syn();
            }
            return;
        }
        if (val == 0) {
            if (code == g_mod_primary) g_phys_mod_primary = false;
            else g_phys_mod_secondary = false;

            if (g_trigger_swallowed && !any_phys_mod_down()) {
                g_trigger_swallowed = false;
                send_client_json("{\"type\":\"trigger_up\"}\n");
            }

            if (g_virt_mod_suppressed) {
                if (!any_phys_mod_down()) {
                    g_virt_mod_suppressed = false;
                }
                return; /* Already synthetically released */
            }

            uinput_emit(EV_KEY, (uint16_t)code, 0);
            uinput_syn();
            return;
        }
        /* Modifier repeat */
        if (!g_virt_mod_suppressed) {
            uinput_emit(EV_KEY, (uint16_t)code, val);
            uinput_syn();
        }
        return;
    }

    /* 2. Intercept trigger key (e.g. V) while modifier is physically held */
    if (code == g_trigger_key) {
        if (val == 1 && any_phys_mod_down()) {
            suppress_virtual_modifier();
            g_trigger_swallowed = true;
            send_client_json("{\"type\":\"trigger_down\"}\n");
            return;
        }
        if (val == 2 && g_trigger_swallowed) {
            return; /* Swallow auto-repeat while holding PTT */
        }
        if (val == 0 && g_trigger_swallowed) {
            g_trigger_swallowed = false;
            send_client_json("{\"type\":\"trigger_up\"}\n");
            return;
        }
    }

    /* 3. Dynamic stop_key (Escape) interception ONLY while hands-free is active */
    if (code == g_stop_key) {
        if (val == 1 && g_grab_escape) {
            g_stop_swallowed = true;
            send_client_json("{\"type\":\"stop_key\"}\n");
            return;
        }
        if (val == 2 && g_stop_swallowed) {
            return;
        }
        if (val == 0 && g_stop_swallowed) {
            g_stop_swallowed = false;
            return;
        }
    }

    /* 4. Normal passthrough */
    uinput_emit(EV_KEY, (uint16_t)code, val);
    uinput_syn();
}

/* Minimal US-QWERTY ASCII -> (evdev keycode, shift) lookup table */
static bool ascii_to_key(unsigned char c, uint16_t *code, bool *shift) {
    *shift = false;
    if (c >= 'a' && c <= 'z') {
        static const uint16_t map[26] = {
            KEY_A, KEY_B, KEY_C, KEY_D, KEY_E, KEY_F, KEY_G, KEY_H, KEY_I, KEY_J,
            KEY_K, KEY_L, KEY_M, KEY_N, KEY_O, KEY_P, KEY_Q, KEY_R, KEY_S, KEY_T,
            KEY_U, KEY_V, KEY_W, KEY_X, KEY_Y, KEY_Z
        };
        *code = map[c - 'a'];
        return true;
    }
    if (c >= 'A' && c <= 'Z') {
        *shift = true;
        return ascii_to_key((unsigned char)(c - 'A' + 'a'), code, shift) && ((*shift = true), true);
    }
    if (c >= '1' && c <= '9') {
        *code = (uint16_t)(KEY_1 + (c - '1'));
        return true;
    }
    switch (c) {
        case '0': *code = KEY_0; return true;
        case ' ': *code = KEY_SPACE; return true;
        case '\n': *code = KEY_ENTER; return true;
        case '\t': *code = KEY_TAB; return true;
        case '-': *code = KEY_MINUS; return true;
        case '_': *code = KEY_MINUS; *shift = true; return true;
        case '=': *code = KEY_EQUAL; return true;
        case '+': *code = KEY_EQUAL; *shift = true; return true;
        case '[': *code = KEY_LEFTBRACE; return true;
        case '{': *code = KEY_LEFTBRACE; *shift = true; return true;
        case ']': *code = KEY_RIGHTBRACE; return true;
        case '}': *code = KEY_RIGHTBRACE; *shift = true; return true;
        case '\\': *code = KEY_BACKSLASH; return true;
        case '|': *code = KEY_BACKSLASH; *shift = true; return true;
        case ';': *code = KEY_SEMICOLON; return true;
        case ':': *code = KEY_SEMICOLON; *shift = true; return true;
        case '\'': *code = KEY_APOSTROPHE; return true;
        case '"': *code = KEY_APOSTROPHE; *shift = true; return true;
        case '`': *code = KEY_GRAVE; return true;
        case '~': *code = KEY_GRAVE; *shift = true; return true;
        case ',': *code = KEY_COMMA; return true;
        case '<': *code = KEY_COMMA; *shift = true; return true;
        case '.': *code = KEY_DOT; return true;
        case '>': *code = KEY_DOT; *shift = true; return true;
        case '/': *code = KEY_SLASH; return true;
        case '?': *code = KEY_SLASH; *shift = true; return true;
        case '!': *code = KEY_1; *shift = true; return true;
        case '@': *code = KEY_2; *shift = true; return true;
        case '#': *code = KEY_3; *shift = true; return true;
        case '$': *code = KEY_4; *shift = true; return true;
        case '%': *code = KEY_5; *shift = true; return true;
        case '^': *code = KEY_6; *shift = true; return true;
        case '&': *code = KEY_7; *shift = true; return true;
        case '*': *code = KEY_8; *shift = true; return true;
        case '(': *code = KEY_9; *shift = true; return true;
        case ')': *code = KEY_0; *shift = true; return true;
        default: return false;
    }
}

static void type_utf8_text(const char *text, unsigned int delay_us) {
    if (g_uinput_fd < 0 || !text) return;
    /* Ensure modifier isn't stuck during typing */
    if (any_phys_mod_down() && !g_virt_mod_suppressed) {
        suppress_virtual_modifier();
    }

    for (const unsigned char *p = (const unsigned char *)text; *p; p++) {
        unsigned char c = *p;
        /* Normalize common UTF-8 typographic punctuation emitted by Scribe v3 */
        if (c == 0xE2 && p[1] == 0x80) {
            if (p[2] == 0x98 || p[2] == 0x99) { c = '\''; p += 2; }
            else if (p[2] == 0x9C || p[2] == 0x9D) { c = '"'; p += 2; }
            else if (p[2] == 0x93 || p[2] == 0x94) { c = '-'; p += 2; }
            else if (p[2] == 0xA6) {
                /* Ellipsis -> "..." */
                for (int k = 0; k < 3; k++) {
                    uinput_key_event(KEY_DOT, 1);
                    uinput_key_event(KEY_DOT, 0);
                    if (delay_us) usleep(delay_us);
                }
                p += 2;
                continue;
            }
        }

        uint16_t code = 0;
        bool shift = false;
        if (!ascii_to_key(c, &code, &shift)) continue;

        if (shift) {
            uinput_key_event(KEY_LEFTSHIFT, 1);
            if (delay_us) usleep(delay_us);
        }
        uinput_key_event(code, 1);
        if (delay_us) usleep(delay_us);
        uinput_key_event(code, 0);
        if (shift) {
            if (delay_us) usleep(delay_us);
            uinput_key_event(KEY_LEFTSHIFT, 0);
        }
        if (delay_us) usleep(delay_us);
    }
}

/* Lightweight JSON field extractors for trusted local Unix socket commands */
static bool json_get_int(const char *line, const char *key, int *out) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\":", key);
    const char *p = strstr(line, pat);
    if (!p) return false;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t') p++;
    char *end = NULL;
    long v = strtol(p, &end, 10);
    if (end == p) return false;
    *out = (int)v;
    return true;
}

static bool json_get_bool(const char *line, const char *key, bool *out) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\":", key);
    const char *p = strstr(line, pat);
    if (!p) return false;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t') p++;
    if (strncmp(p, "true", 4) == 0) { *out = true; return true; }
    if (strncmp(p, "false", 5) == 0) { *out = false; return true; }
    return false;
}

static bool json_get_string(const char *line, const char *key, char *out, size_t out_size) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\":", key);
    const char *p = strstr(line, pat);
    if (!p) return false;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t') p++;
    if (*p != '"') return false;
    p++;
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < out_size) {
        if (*p == '\\' && p[1]) {
            p++;
            switch (*p) {
                case 'n': out[i++] = '\n'; break;
                case 't': out[i++] = '\t'; break;
                case 'r': out[i++] = '\r'; break;
                case '"': out[i++] = '"'; break;
                case '\\': out[i++] = '\\'; break;
                default: out[i++] = *p; break;
            }
            p++;
        } else {
            out[i++] = *p++;
        }
    }
    out[i] = '\0';
    return true;
}

static void handle_client_command(const char *line) {
    char cmd_type[64] = {0};
    if (!json_get_string(line, "type", cmd_type, sizeof(cmd_type))) return;

    if (strcmp(cmd_type, "set_grab_escape") == 0) {
        bool enabled = false;
        if (json_get_bool(line, "enabled", &enabled)) {
            g_grab_escape = enabled;
        }
    } else if (strcmp(cmd_type, "set_binding") == 0) {
        int mod = 0, key = 0, stop = 0;
        if (json_get_int(line, "modifier", &mod) && mod > 0) {
            g_mod_primary = mod;
            if (mod == KEY_LEFTMETA) g_mod_secondary = KEY_RIGHTMETA;
            else if (mod == KEY_LEFTCTRL) g_mod_secondary = KEY_RIGHTCTRL;
            else if (mod == KEY_LEFTALT) g_mod_secondary = KEY_RIGHTALT;
            else if (mod == KEY_LEFTSHIFT) g_mod_secondary = KEY_RIGHTSHIFT;
            else g_mod_secondary = 0;
        }
        if (json_get_int(line, "key", &key) && key > 0) g_trigger_key = key;
        if (json_get_int(line, "stop_key", &stop) && stop > 0) g_stop_key = stop;
        fprintf(stderr, "[inputd] Updated binding: mod=%d/%d key=%d stop=%d\n",
                g_mod_primary, g_mod_secondary, g_trigger_key, g_stop_key);
    } else if (strcmp(cmd_type, "type_text") == 0) {
        static char text_buf[LINE_BUF_SIZE];
        int delay_us = 1500;
        json_get_int(line, "delay_us", &delay_us);
        if (delay_us < 0) delay_us = 0;
        if (delay_us > 50000) delay_us = 50000;
        if (json_get_string(line, "text", text_buf, sizeof(text_buf))) {
            type_utf8_text(text_buf, (unsigned int)delay_us);
            send_client_json("{\"type\":\"typed_ok\"}\n");
        }
    } else if (strcmp(cmd_type, "rescan") == 0) {
        /* Detach any keyboards whose uaccess ACL was revoked on uninstall */
        for (int i = g_kbd_count - 1; i >= 0; i--) {
            if (access(g_kbds[i].path, R_OK) != 0) {
                remove_keyboard_at(i);
            }
        }
        scan_keyboards(false);
        send_hello_json();
    } else if (strcmp(cmd_type, "ping") == 0) {
        send_client_json("{\"type\":\"pong\"}\n");
    }
}

static int setup_unix_server(const char *sock_path) {
    unlink(sock_path);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(sock_path) >= sizeof(addr.sun_path)) {
        fprintf(stderr, "[inputd] Socket path too long: %s\n", sock_path);
        close(fd);
        return -1;
    }
    memcpy(addr.sun_path, sock_path, strlen(sock_path) + 1);

    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        fprintf(stderr, "[inputd] bind(%s) failed: %s\n", sock_path, strerror(errno));
        close(fd);
        return -1;
    }
    chmod(sock_path, 0660);
    if (listen(fd, 4) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

static void cleanup(void) {
    /* Release any virtually held modifiers cleanly */
    if (g_uinput_fd >= 0) {
        uinput_key_event(KEY_LEFTSHIFT, 0);
        uinput_key_event((uint16_t)g_mod_primary, 0);
        if (g_mod_secondary > 0) uinput_key_event((uint16_t)g_mod_secondary, 0);
        ioctl(g_uinput_fd, UI_DEV_DESTROY);
        close(g_uinput_fd);
        g_uinput_fd = -1;
    }
    for (int i = 0; i < g_kbd_count; i++) {
        ioctl(g_kbds[i].fd, EVIOCGRAB, 0);
        close(g_kbds[i].fd);
    }
    g_kbd_count = 0;
    if (g_client_fd >= 0) close(g_client_fd);
    if (g_server_fd >= 0) close(g_server_fd);
    if (g_inotify_fd >= 0) close(g_inotify_fd);
    if (g_socket_path[0]) unlink(g_socket_path);
}

int main(int argc, char **argv) {
    bool dry_probe = false;
    const char *runtime_dir = getenv("XDG_RUNTIME_DIR");
    snprintf(g_socket_path, sizeof(g_socket_path), "%s/openscribe-inputd.sock",
             (runtime_dir && runtime_dir[0]) ? runtime_dir : "/tmp");

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--dry-probe") == 0) {
            dry_probe = true;
        } else if (strcmp(argv[i], "--socket") == 0 && i + 1 < argc) {
            snprintf(g_socket_path, sizeof(g_socket_path), "%s", argv[++i]);
        }
    }

    if (dry_probe) {
        printf("OpenScribe inputd dry probe:\n");
        printf("  /dev/uinput writable: %s\n", access("/dev/uinput", W_OK) == 0 ? "YES" : "NO");
        printf("  Accessible keyboards:\n");
        scan_keyboards(true);
        return 0;
    }

    signal(SIGINT, handle_signal);
    signal(SIGTERM, handle_signal);
    signal(SIGPIPE, SIG_IGN);

    g_uinput_fd = setup_uinput();
    if (g_uinput_fd < 0) return 1;

    g_server_fd = setup_unix_server(g_socket_path);
    if (g_server_fd < 0) {
        cleanup();
        return 1;
    }

    g_inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (g_inotify_fd >= 0) {
        inotify_add_watch(g_inotify_fd, "/dev/input", IN_CREATE | IN_ATTRIB);
    }

    scan_keyboards(false);
    fprintf(stderr, "[inputd] Ready on %s (%d keyboards grabbed)\n", g_socket_path, g_kbd_count);

    char rx_buf[LINE_BUF_SIZE];
    size_t rx_len = 0;

    while (g_running) {
        struct pollfd fds[MAX_KBDS + 3];
        int nfds = 0;

        int server_idx = nfds++;
        fds[server_idx].fd = g_server_fd;
        fds[server_idx].events = POLLIN;

        int client_idx = -1;
        if (g_client_fd >= 0) {
            client_idx = nfds++;
            fds[client_idx].fd = g_client_fd;
            fds[client_idx].events = POLLIN;
        }

        int inotify_idx = -1;
        if (g_inotify_fd >= 0) {
            inotify_idx = nfds++;
            fds[inotify_idx].fd = g_inotify_fd;
            fds[inotify_idx].events = POLLIN;
        }

        int kbd_start = nfds;
        for (int i = 0; i < g_kbd_count; i++) {
            fds[nfds].fd = g_kbds[i].fd;
            fds[nfds].events = POLLIN;
            nfds++;
        }

        int rc = poll(fds, (nfds_t)nfds, 500);
        if (rc < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (rc == 0) continue;

        /* Accept new daemon connection (single active controller at a time) */
        if (fds[server_idx].revents & POLLIN) {
            int cfd = accept4(g_server_fd, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
            if (cfd >= 0) {
                if (g_client_fd >= 0) close(g_client_fd);
                g_client_fd = cfd;
                rx_len = 0;
                send_hello_json();
            }
        }

        /* Read NDJSON commands from OpenScribe daemon */
        if (client_idx >= 0 && (fds[client_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
            ssize_t n = read(g_client_fd, rx_buf + rx_len, sizeof(rx_buf) - 1 - rx_len);
            if (n <= 0) {
                if (n == 0 || (errno != EAGAIN && errno != EWOULDBLOCK)) {
                    close(g_client_fd);
                    g_client_fd = -1;
                    g_grab_escape = false;
                    rx_len = 0;
                }
            } else {
                rx_len += (size_t)n;
                rx_buf[rx_len] = '\0';
                char *start = rx_buf;
                char *nl;
                while ((nl = strchr(start, '\n')) != NULL) {
                    *nl = '\0';
                    if (*start) handle_client_command(start);
                    start = nl + 1;
                }
                size_t rem = rx_len - (size_t)(start - rx_buf);
                if (rem > 0 && start != rx_buf) memmove(rx_buf, start, rem);
                rx_len = rem;
                if (rx_len >= sizeof(rx_buf) - 2) rx_len = 0;
            }
        }

        /* Hotplug new keyboards */
        if (inotify_idx >= 0 && (fds[inotify_idx].revents & POLLIN)) {
            char ibuf[4096];
            while (read(g_inotify_fd, ibuf, sizeof(ibuf)) > 0) {}
            usleep(50000);
            scan_keyboards(false);
            send_hello_json();
        }

        /* Process keyboard events */
        for (int i = g_kbd_count - 1; i >= 0; i--) {
            short rev = fds[kbd_start + i].revents;
            if (rev & (POLLHUP | POLLERR | POLLNVAL)) {
                remove_keyboard_at(i);
                continue;
            }
            if (!(rev & POLLIN)) continue;
            struct input_event ev;
            while (true) {
                ssize_t n = read(g_kbds[i].fd, &ev, sizeof(ev));
                if (n == (ssize_t)sizeof(ev)) {
                    process_input_event(&ev);
                } else {
                    if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK) {
                        remove_keyboard_at(i);
                    }
                    break;
                }
            }
        }
    }

    cleanup();
    return 0;
}
