/*
 * openscribe-inputd.c — Minimal zero-dependency Linux evdev + uinput passthrough
 * hotkey interceptor and virtual keyboard text injector for OpenScribe.
 *
 * Build (<80 ms, zero external dependencies):
 *   gcc -O2 -Wall -Wextra -o dist/openscribe-inputd native/inputd/openscribe-inputd.c
 */

#define _GNU_SOURCE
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
#define MAX_KBDS           32
#define LINE_BUF_SIZE      65536

#define BITS_PER_LONG (sizeof(long) * 8)
#define NBITS(x)      ((((x) - 1) / BITS_PER_LONG) + 1)
#define TEST_BIT(b,a) (((a)[(b) / BITS_PER_LONG] >> ((b) % BITS_PER_LONG)) & 1UL)

typedef struct {
    int fd;
    char path[300];
    char name[128];
} KbdDevice;

typedef struct {
    uint16_t code;
    uint8_t shift;
} KeyMap;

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

/* Live modifier/trigger tracking (-1 = not held, >= 0 = owning keyboard fd) */
static int g_mod_primary_fd = -1;
static int g_mod_secondary_fd = -1;
static int g_trigger_fd = -1;
static bool g_virt_mod_suppressed = false;
static bool g_stop_swallowed = false;

/* O(1) US-QWERTY ASCII -> (evdev keycode, shift) table */
static const KeyMap ASCII_KEYMAP[128] = {
    ['\t'] = { KEY_TAB, 0 },        ['\n'] = { KEY_ENTER, 0 },      [' ']  = { KEY_SPACE, 0 },
    ['!']  = { KEY_1, 1 },          ['"']  = { KEY_APOSTROPHE, 1 }, ['#']  = { KEY_3, 1 },
    ['$']  = { KEY_4, 1 },          ['%']  = { KEY_5, 1 },          ['&']  = { KEY_7, 1 },
    ['\''] = { KEY_APOSTROPHE, 0 }, ['(']  = { KEY_9, 1 },          [')']  = { KEY_0, 1 },
    ['*']  = { KEY_8, 1 },          ['+']  = { KEY_EQUAL, 1 },      [',']  = { KEY_COMMA, 0 },
    ['-']  = { KEY_MINUS, 0 },      ['.']  = { KEY_DOT, 0 },        ['/']  = { KEY_SLASH, 0 },
    ['0']  = { KEY_0, 0 },          ['1']  = { KEY_1, 0 },          ['2']  = { KEY_2, 0 },
    ['3']  = { KEY_3, 0 },          ['4']  = { KEY_4, 0 },          ['5']  = { KEY_5, 0 },
    ['6']  = { KEY_6, 0 },          ['7']  = { KEY_7, 0 },          ['8']  = { KEY_8, 0 },
    ['9']  = { KEY_9, 0 },          [':']  = { KEY_SEMICOLON, 1 },  [';']  = { KEY_SEMICOLON, 0 },
    ['<']  = { KEY_COMMA, 1 },      ['=']  = { KEY_EQUAL, 0 },      ['>']  = { KEY_DOT, 1 },
    ['?']  = { KEY_SLASH, 1 },      ['@']  = { KEY_2, 1 },
    ['A']  = { KEY_A, 1 }, ['B'] = { KEY_B, 1 }, ['C'] = { KEY_C, 1 }, ['D'] = { KEY_D, 1 },
    ['E']  = { KEY_E, 1 }, ['F'] = { KEY_F, 1 }, ['G'] = { KEY_G, 1 }, ['H'] = { KEY_H, 1 },
    ['I']  = { KEY_I, 1 }, ['J'] = { KEY_J, 1 }, ['K'] = { KEY_K, 1 }, ['L'] = { KEY_L, 1 },
    ['M']  = { KEY_M, 1 }, ['N'] = { KEY_N, 1 }, ['O'] = { KEY_O, 1 }, ['P'] = { KEY_P, 1 },
    ['Q']  = { KEY_Q, 1 }, ['R'] = { KEY_R, 1 }, ['S'] = { KEY_S, 1 }, ['T'] = { KEY_T, 1 },
    ['U']  = { KEY_U, 1 }, ['V'] = { KEY_V, 1 }, ['W'] = { KEY_W, 1 }, ['X'] = { KEY_X, 1 },
    ['Y']  = { KEY_Y, 1 }, ['Z'] = { KEY_Z, 1 },
    ['[']  = { KEY_LEFTBRACE, 0 },  ['\\'] = { KEY_BACKSLASH, 0 },  [']']  = { KEY_RIGHTBRACE, 0 },
    ['^']  = { KEY_6, 1 },          ['_']  = { KEY_MINUS, 1 },      ['`']  = { KEY_GRAVE, 0 },
    ['a']  = { KEY_A, 0 }, ['b'] = { KEY_B, 0 }, ['c'] = { KEY_C, 0 }, ['d'] = { KEY_D, 0 },
    ['e']  = { KEY_E, 0 }, ['f'] = { KEY_F, 0 }, ['g'] = { KEY_G, 0 }, ['h'] = { KEY_H, 0 },
    ['i']  = { KEY_I, 0 }, ['j'] = { KEY_J, 0 }, ['k'] = { KEY_K, 0 }, ['l'] = { KEY_L, 0 },
    ['m']  = { KEY_M, 0 }, ['n'] = { KEY_N, 0 }, ['o'] = { KEY_O, 0 }, ['p'] = { KEY_P, 0 },
    ['q']  = { KEY_Q, 0 }, ['r'] = { KEY_R, 0 }, ['s'] = { KEY_S, 0 }, ['t'] = { KEY_T, 0 },
    ['u']  = { KEY_U, 0 }, ['v'] = { KEY_V, 0 }, ['w'] = { KEY_W, 0 }, ['x'] = { KEY_X, 0 },
    ['y']  = { KEY_Y, 0 }, ['z'] = { KEY_Z, 0 },
    ['{']  = { KEY_LEFTBRACE, 1 },  ['|']  = { KEY_BACKSLASH, 1 },  ['}']  = { KEY_RIGHTBRACE, 1 },
    ['~']  = { KEY_GRAVE, 1 },
};

static void handle_signal(int sig) {
    (void)sig;
    g_running = 0;
}

static bool is_mod_key(int code) {
    return code == g_mod_primary || (g_mod_secondary > 0 && code == g_mod_secondary);
}

static bool any_phys_mod_down(void) {
    return g_mod_primary_fd >= 0 || g_mod_secondary_fd >= 0;
}

static void uinput_key_event(uint16_t code, int32_t value) {
    if (g_uinput_fd < 0) return;
    struct input_event evs[2];
    memset(evs, 0, sizeof(evs));
    evs[0].type = EV_KEY;
    evs[0].code = code;
    evs[0].value = value;
    evs[1].type = EV_SYN;
    evs[1].code = SYN_REPORT;
    if (write(g_uinput_fd, evs, sizeof(evs)) < 0) {
        /* ignore transient write errors */
    }
}

static void send_client_json(const char *json_line) {
    if (g_client_fd < 0) return;
    ssize_t n = send(g_client_fd, json_line, strlen(json_line), MSG_NOSIGNAL);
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
    for (int code = 1; code < 248; code++) ioctl(fd, UI_SET_KEYBIT, code);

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

static bool is_keyboard_device(int fd, char *name_buf, size_t name_len) {
    struct input_id id = {0};
    if (ioctl(fd, EVIOCGID, &id) < 0) return false;
    if (id.vendor == OPENSCRIBE_VENDOR && id.product == OPENSCRIBE_PRODUCT) return false;

    if (ioctl(fd, EVIOCGNAME(name_len), name_buf) < 0) snprintf(name_buf, name_len, "unknown");

    unsigned long ev_bits[NBITS(EV_MAX)] = {0};
    unsigned long key_bits[NBITS(KEY_MAX)] = {0};
    if (ioctl(fd, EVIOCGBIT(0, sizeof(ev_bits)), ev_bits) < 0 || !TEST_BIT(EV_KEY, ev_bits)) {
        return false;
    }
    if (ioctl(fd, EVIOCGBIT(EV_KEY, sizeof(key_bits)), key_bits) < 0) return false;

    /* Must look like a real typing keyboard (has A, V, ENTER, ESC) */
    return TEST_BIT(KEY_A, key_bits) && TEST_BIT(KEY_V, key_bits) &&
           TEST_BIT(KEY_ENTER, key_bits) && TEST_BIT(KEY_ESC, key_bits);
}

static void wait_until_keys_released(int fd) {
    unsigned long key_state[NBITS(KEY_MAX)];
    for (int attempt = 0; attempt < 15; attempt++) {
        memset(key_state, 0, sizeof(key_state));
        if (ioctl(fd, EVIOCGKEY(sizeof(key_state)), key_state) < 0) return;
        bool any_down = false;
        for (size_t i = 0; i < NBITS(KEY_MAX); i++) {
            if (key_state[i] != 0) { any_down = true; break; }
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
    return ((words[count - 1 - word_idx] >> bit_idx) & 1UL) != 0;
}

static bool read_sysfs_kbd_info(const char *ev_name, char *name_out, size_t name_len) {
    char path[320];
    snprintf(path, sizeof(path), "/sys/class/input/%s/device/capabilities/key", ev_name);
    FILE *cf = fopen(path, "r");
    if (!cf) return false;
    char cap_line[512] = {0};
    bool ok = fgets(cap_line, sizeof(cap_line), cf) != NULL;
    fclose(cf);
    if (!ok) return false;

    if (!sysfs_bitmask_has_key(cap_line, KEY_A) || !sysfs_bitmask_has_key(cap_line, KEY_V) ||
        !sysfs_bitmask_has_key(cap_line, KEY_ENTER) || !sysfs_bitmask_has_key(cap_line, KEY_ESC)) {
        return false;
    }

    snprintf(path, sizeof(path), "/sys/class/input/%s/device/name", ev_name);
    FILE *nf = fopen(path, "r");
    if (!nf) return false;
    ok = fgets(name_out, (int)name_len, nf) != NULL;
    fclose(nf);
    if (!ok) return false;

    size_t len = strlen(name_out);
    while (len > 0 && (name_out[len - 1] == '\n' || name_out[len - 1] == '\r')) name_out[--len] = '\0';
    return len > 0 && strcmp(name_out, "OpenScribe Virtual Keyboard") != 0;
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
                if (dry_probe) printf("  [permission denied] %s — %s\n", path, sys_name);
            }
        }
        return;
    }

    char name[128] = {0};
    if (!is_keyboard_device(fd, name, sizeof(name))) {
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
    int fd = g_kbds[idx].fd;
    fprintf(stderr, "[inputd] Detached keyboard: %s (%s)\n", g_kbds[idx].path, g_kbds[idx].name);
    ioctl(fd, EVIOCGRAB, 0);
    close(fd);
    g_kbds[idx] = g_kbds[--g_kbd_count];
    if (fd == g_mod_primary_fd) g_mod_primary_fd = -1;
    if (fd == g_mod_secondary_fd) g_mod_secondary_fd = -1;
    if (!any_phys_mod_down()) g_virt_mod_suppressed = false;
    if (g_trigger_fd >= 0 && (fd == g_trigger_fd || g_kbd_count == 0)) {
        g_trigger_fd = -1;
        send_client_json("{\"type\":\"trigger_up\"}\n");
    }
}

static void rescan_keyboards(void) {
    for (int i = g_kbd_count - 1; i >= 0; i--) {
        if (access(g_kbds[i].path, R_OK) != 0) remove_keyboard_at(i);
    }
    scan_keyboards(false);
    send_hello_json();
}

/* Suppress GNOME Activities Overview + release virtual Super modifier cleanly */
static void suppress_virtual_modifier(void) {
    if (g_virt_mod_suppressed) return;
    /* KEY_F24 is verified inert in xkeyboard-config (unlike F20..F23) */
    uinput_key_event(KEY_F24, 1);
    uinput_key_event(KEY_F24, 0);
    if (g_mod_primary_fd >= 0) uinput_key_event((uint16_t)g_mod_primary, 0);
    if (g_mod_secondary_fd >= 0 && g_mod_secondary > 0) uinput_key_event((uint16_t)g_mod_secondary, 0);
    g_virt_mod_suppressed = true;
}

static void process_input_event(int src_fd, const struct input_event *ev) {
    /* uinput only exposes EV_KEY + EV_SYN; every EV_KEY path emits its own SYN_REPORT. */
    if (ev->type != EV_KEY) return;

    int code = ev->code;
    int val = ev->value; /* 0 = up, 1 = down, 2 = repeat */

    /* 1. Track configured modifier key (e.g. Super) */
    if (is_mod_key(code)) {
        if (val == 1) {
            if (code == g_mod_primary) g_mod_primary_fd = src_fd;
            else g_mod_secondary_fd = src_fd;
            if (!g_virt_mod_suppressed) uinput_key_event((uint16_t)code, 1);
            return;
        }
        if (val == 0) {
            if (code == g_mod_primary) g_mod_primary_fd = -1;
            else g_mod_secondary_fd = -1;

            /* Keep g_trigger_fd active until the trigger key itself is released
             * so holding V after releasing Super stays in push-to-talk without leaking V. */
            if (g_virt_mod_suppressed) {
                if (!any_phys_mod_down()) g_virt_mod_suppressed = false;
                return;
            }
            uinput_key_event((uint16_t)code, 0);
            return;
        }
        if (!g_virt_mod_suppressed) uinput_key_event((uint16_t)code, val);
        return;
    }

    /* 2. Intercept trigger key (e.g. V) while modifier is physically held */
    if (code == g_trigger_key) {
        if (val == 1 && any_phys_mod_down()) {
            suppress_virtual_modifier();
            g_trigger_fd = src_fd;
            send_client_json("{\"type\":\"trigger_down\"}\n");
            return;
        }
        if (val == 2 && g_trigger_fd >= 0) return;
        if (val == 0 && g_trigger_fd >= 0) {
            g_trigger_fd = -1;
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
        if (val == 2 && g_stop_swallowed) return;
        if (val == 0 && g_stop_swallowed) {
            g_stop_swallowed = false;
            return;
        }
    }

    /* 4. Normal passthrough */
    uinput_key_event((uint16_t)code, val);
}

static void type_utf8_text(const char *text, unsigned int delay_us) {
    if (g_uinput_fd < 0 || !text) return;
    if (any_phys_mod_down() && !g_virt_mod_suppressed) suppress_virtual_modifier();

    unsigned int half = delay_us / 2;
    unsigned int shift_gap = delay_us / 4;

    for (const unsigned char *p = (const unsigned char *)text; *p; p++) {
        unsigned char c = *p;
        /* Normalize common UTF-8 typographic punctuation emitted by Scribe v3 */
        if (c == 0xE2 && p[1] == 0x80) {
            if (p[2] == 0x98 || p[2] == 0x99) { c = '\''; p += 2; }
            else if (p[2] == 0x9C || p[2] == 0x9D) { c = '"'; p += 2; }
            else if (p[2] == 0x93 || p[2] == 0x94) { c = '-'; p += 2; }
            else if (p[2] == 0xA6) {
                for (int k = 0; k < 3; k++) {
                    uinput_key_event(KEY_DOT, 1);
                    if (half) usleep(half);
                    uinput_key_event(KEY_DOT, 0);
                    if (delay_us - half) usleep(delay_us - half);
                }
                p += 2;
                continue;
            }
        }
        if (c >= 128) continue;

        KeyMap km = ASCII_KEYMAP[c];
        if (!km.code) continue;

        if (km.shift) {
            uinput_key_event(KEY_LEFTSHIFT, 1);
            if (shift_gap) usleep(shift_gap);
        }
        uinput_key_event(km.code, 1);
        if (half) usleep(half);
        uinput_key_event(km.code, 0);
        if (km.shift) {
            if (shift_gap) usleep(shift_gap);
            uinput_key_event(KEY_LEFTSHIFT, 0);
        }
        if (delay_us - half) usleep(delay_us - half);
    }
}

/* String-aware top-level JSON field scanner (immune to key-order or text-value collisions). */
static const char *skip_json_string(const char *p) {
    if (*p != '"') return p;
    for (p++; *p; p++) {
        if (*p == '\\' && p[1]) { p++; continue; }
        if (*p == '"') return p + 1;
    }
    return p;
}

static const char *json_find_value(const char *line, const char *key) {
    size_t key_len = strlen(key);
    const char *p = line;
    while (*p == ' ' || *p == '\t') p++;
    if (*p != '{') return NULL;
    p++;

    while (*p) {
        while (*p == ' ' || *p == '\t' || *p == ',') p++;
        if (*p != '"') break;
        const char *kstart = p + 1;
        const char *kend = skip_json_string(p);
        if (kend <= kstart || kend[-1] != '"') break;
        size_t klen = (size_t)((kend - 1) - kstart);
        p = kend;

        while (*p == ' ' || *p == '\t') p++;
        if (*p != ':') break;
        p++;
        while (*p == ' ' || *p == '\t') p++;

        if (klen == key_len && memcmp(kstart, key, key_len) == 0) return p;

        if (*p == '"') {
            p = skip_json_string(p);
        } else {
            int depth = 0;
            while (*p) {
                if (*p == '"') { p = skip_json_string(p); continue; }
                if (*p == '{' || *p == '[') depth++;
                else if (*p == '}' || *p == ']') {
                    if (depth == 0) break;
                    depth--;
                } else if (*p == ',' && depth == 0) {
                    break;
                }
                p++;
            }
        }
    }
    return NULL;
}

static bool json_get_int(const char *line, const char *key, int *out) {
    const char *p = json_find_value(line, key);
    if (!p) return false;
    char *end = NULL;
    long v = strtol(p, &end, 10);
    if (end == p) return false;
    *out = (int)v;
    return true;
}

static bool json_get_bool(const char *line, const char *key, bool *out) {
    const char *p = json_find_value(line, key);
    if (!p) return false;
    if (strncmp(p, "true", 4) == 0) { *out = true; return true; }
    if (strncmp(p, "false", 5) == 0) { *out = false; return true; }
    return false;
}

static bool json_get_string(const char *line, const char *key, char *out, size_t out_size) {
    const char *p = json_find_value(line, key);
    if (!p || *p != '"') return false;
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
        if (json_get_bool(line, "enabled", &enabled)) g_grab_escape = enabled;
    } else if (strcmp(cmd_type, "set_binding") == 0) {
        int mod = 0, key = 0, stop = 0;
        if (json_get_int(line, "modifier", &mod) && mod > 0) {
            if (mod != g_mod_primary) {
                g_mod_primary_fd = g_mod_secondary_fd = -1;
                g_virt_mod_suppressed = false;
            }
            g_mod_primary = mod;
            g_mod_secondary =
                mod == KEY_LEFTMETA ? KEY_RIGHTMETA :
                mod == KEY_LEFTCTRL ? KEY_RIGHTCTRL :
                mod == KEY_LEFTALT ? KEY_RIGHTALT :
                mod == KEY_LEFTSHIFT ? KEY_RIGHTSHIFT : 0;
        }
        if (json_get_int(line, "key", &key) && key > 0) {
            if (key != g_trigger_key && g_trigger_fd >= 0) {
                g_trigger_fd = -1;
                send_client_json("{\"type\":\"trigger_up\"}\n");
            }
            g_trigger_key = key;
        }
        if (json_get_int(line, "stop_key", &stop) && stop > 0) {
            if (stop != g_stop_key) g_stop_swallowed = false;
            g_stop_key = stop;
        }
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
        rescan_keyboards();
    } else if (strcmp(cmd_type, "ping") == 0) {
        send_client_json("{\"type\":\"pong\"}\n");
    }
}

static int setup_unix_server(const char *sock_path) {
    unlink(sock_path);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;

    struct sockaddr_un addr = {0};
    addr.sun_family = AF_UNIX;
    if (strlen(sock_path) >= sizeof(addr.sun_path)) {
        fprintf(stderr, "[inputd] Socket path too long: %s\n", sock_path);
        close(fd);
        return -1;
    }
    memcpy(addr.sun_path, sock_path, strlen(sock_path) + 1);

    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0 || listen(fd, 4) < 0) {
        fprintf(stderr, "[inputd] socket(%s) failed: %s\n", sock_path, strerror(errno));
        close(fd);
        return -1;
    }
    chmod(sock_path, 0660);
    return fd;
}

static void cleanup(void) {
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
    if (g_server_fd < 0) { cleanup(); return 1; }

    g_inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (g_inotify_fd >= 0) inotify_add_watch(g_inotify_fd, "/dev/input", IN_CREATE | IN_ATTRIB);

    scan_keyboards(false);
    fprintf(stderr, "[inputd] Ready on %s (%d keyboards grabbed)\n", g_socket_path, g_kbd_count);

    char rx_buf[LINE_BUF_SIZE];
    size_t rx_len = 0;

    while (g_running) {
        struct pollfd fds[MAX_KBDS + 3];
        int nfds = 0;

        int server_idx = nfds++;
        fds[server_idx] = (struct pollfd){ .fd = g_server_fd, .events = POLLIN };

        int client_idx = -1;
        if (g_client_fd >= 0) {
            client_idx = nfds++;
            fds[client_idx] = (struct pollfd){ .fd = g_client_fd, .events = POLLIN };
        }

        int inotify_idx = -1;
        if (g_inotify_fd >= 0) {
            inotify_idx = nfds++;
            fds[inotify_idx] = (struct pollfd){ .fd = g_inotify_fd, .events = POLLIN };
        }

        int kbd_start = nfds;
        for (int i = 0; i < g_kbd_count; i++) {
            fds[nfds++] = (struct pollfd){ .fd = g_kbds[i].fd, .events = POLLIN };
        }

        int rc = poll(fds, (nfds_t)nfds, 500);
        if (rc < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (rc == 0) continue;

        if (fds[server_idx].revents & POLLIN) {
            int cfd = accept4(g_server_fd, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
            if (cfd >= 0) {
                if (g_client_fd >= 0) close(g_client_fd);
                g_client_fd = cfd;
                rx_len = 0;
                send_hello_json();
            }
        }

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
                rx_len = (rem >= sizeof(rx_buf) - 2) ? 0 : rem;
            }
        }

        if (inotify_idx >= 0 && (fds[inotify_idx].revents & POLLIN)) {
            char ibuf[4096] __attribute__((aligned(__alignof__(struct inotify_event))));
            bool event_changed = false;
            ssize_t len;
            while ((len = read(g_inotify_fd, ibuf, sizeof(ibuf))) > 0) {
                for (char *ptr = ibuf; ptr < ibuf + len; ) {
                    const struct inotify_event *ie = (const struct inotify_event *)ptr;
                    if (ie->len > 0 && strncmp(ie->name, "event", 5) == 0) event_changed = true;
                    ptr += sizeof(struct inotify_event) + ie->len;
                }
            }
            if (event_changed) {
                usleep(20000);
                rescan_keyboards();
            }
        }

        for (int i = g_kbd_count - 1; i >= 0; i--) {
            short rev = fds[kbd_start + i].revents;
            if (rev & (POLLHUP | POLLERR | POLLNVAL)) {
                remove_keyboard_at(i);
                continue;
            }
            if (!(rev & POLLIN)) continue;
            struct input_event ev;
            int kfd = g_kbds[i].fd;
            while (true) {
                ssize_t n = read(kfd, &ev, sizeof(ev));
                if (n == (ssize_t)sizeof(ev)) {
                    process_input_event(kfd, &ev);
                } else {
                    if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK) remove_keyboard_at(i);
                    break;
                }
            }
        }
    }

    cleanup();
    return 0;
}
