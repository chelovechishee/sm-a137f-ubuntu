// SPDX-License-Identifier: GPL-2.0-or-later
/* a13-words: the session-bus service (own code, sd-bus).
 *
 * org.a13.Words at /org/a13/Words, interface org.a13.Words1 (INTEGRATION.md).
 * Single-threaded: every queued message is read first, then only the newest
 * pending Suggest is worked on, so a fast typist never builds a queue. Every
 * method returns at once; the words come back in the Suggestions signal, sent
 * only to the caller. Nothing typed is ever logged or kept after use. */
#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <systemd/sd-bus.h>
#include "engine.h"

#define BUS_NAME   "org.a13.Words"
#define OBJ_PATH   "/org/a13/Words"
#define IFACE      "org.a13.Words1"
#define SAVE_DELAY 30          /* seconds after a Learn */
#define VERSION    "1.0"

static a13w *E;
static sd_bus *bus;
static volatile sig_atomic_t quit;
static int idle_exit_s = 900;
static char data_path[4096], learned_path[4096];
static double save_at, last_call;

static struct {
    int      set;
    char    *sender;
    char    *before;
    int      lang;
    uint32_t flags, serial;
} pending;

static double now_s(void)
{
    struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec + t.tv_nsec / 1e9;
}

static void drop_pending_text(void)
{
    if (pending.before) { explicit_bzero(pending.before, strlen(pending.before)); free(pending.before); }
    pending.before = NULL;
    free(pending.sender); pending.sender = NULL;
}

static int lang_of(const char *s)
{
    if (!strcmp(s, "ru")) return A13W_LANG_RU;
    if (!strcmp(s, "en") || !strcmp(s, "us")) return A13W_LANG_EN;
    return A13W_LANG_AUTO;
}

static int m_suggest(sd_bus_message *m, void *u, sd_bus_error *err)
{
    const char *before, *lang; uint32_t flags, serial;
    int r = sd_bus_message_read(m, "ssuu", &before, &lang, &flags, &serial);
    if (r < 0) return r;
    size_t len = strlen(before);
    if (len > 1024) before += len - 1024;      /* the engine uses the last 256 bytes */
    drop_pending_text();
    pending.before = strdup(before);
    pending.sender = strdup(sd_bus_message_get_sender(m) ? sd_bus_message_get_sender(m) : "");
    pending.lang = lang_of(lang);
    pending.flags = flags; pending.serial = serial;
    pending.set = 1;
    return sd_bus_reply_method_return(m, NULL);
}

static int m_learn(sd_bus_message *m, void *u, sd_bus_error *err)
{
    const char *word; uint32_t flags;
    int r = sd_bus_message_read(m, "su", &word, &flags);
    if (r < 0) return r;
    if (a13w_learn(E, word, flags) && !save_at) save_at = now_s() + SAVE_DELAY;
    return sd_bus_reply_method_return(m, NULL);
}

static int m_forget_word(sd_bus_message *m, void *u, sd_bus_error *err)
{
    const char *word;
    int r = sd_bus_message_read(m, "s", &word);
    if (r < 0) return r;
    a13w_forget_word(E, word);
    a13w_save(E);
    return sd_bus_reply_method_return(m, NULL);
}

static int m_forget(sd_bus_message *m, void *u, sd_bus_error *err)
{
    a13w_forget_all(E);
    save_at = 0;
    return sd_bus_reply_method_return(m, NULL);
}

static int m_info(sd_bus_message *m, void *u, sd_bus_error *err)
{
    sd_bus_message *r = NULL;
    int k = sd_bus_message_new_method_return(m, &r);
    if (k < 0) return k;
    sd_bus_message_open_container(r, 'a', "{sv}");
    sd_bus_message_append(r, "{sv}", "version", "s", VERSION);
    sd_bus_message_append(r, "{sv}", "words", "u", a13w_nwords(E));
    sd_bus_message_append(r, "{sv}", "learned", "i", a13w_learned_count(E));
    sd_bus_message_append(r, "{sv}", "data", "s", data_path);
    sd_bus_message_append(r, "{sv}", "learned-file", "s", learned_path);
    sd_bus_message_close_container(r);
    k = sd_bus_send(NULL, r, NULL);
    sd_bus_message_unref(r);
    return k;
}

static const sd_bus_vtable vtable[] = {
    SD_BUS_VTABLE_START(0),
    SD_BUS_METHOD_WITH_ARGS("Suggest",
        SD_BUS_ARGS("s", before, "s", lang, "u", flags, "u", serial), SD_BUS_NO_RESULT,
        m_suggest, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD_WITH_ARGS("Learn", SD_BUS_ARGS("s", word, "u", flags), SD_BUS_NO_RESULT,
        m_learn, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD_WITH_ARGS("ForgetWord", SD_BUS_ARGS("s", word), SD_BUS_NO_RESULT,
        m_forget_word, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD("Forget", "", "", m_forget, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD_WITH_ARGS("GetInfo", SD_BUS_NO_ARGS, SD_BUS_RESULT("a{sv}", info),
        m_info, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_SIGNAL_WITH_ARGS("Suggestions",
        SD_BUS_ARGS("u", serial, "as", words, "i", autocorrect, "s", typed), 0),
    SD_BUS_VTABLE_END
};

static void answer_pending(void)
{
    a13w_result res;
    pending.set = 0;
    a13w_suggest(E, pending.before, pending.lang, pending.flags, &res);
    sd_bus_message *m = NULL;
    if (sd_bus_message_new_signal(bus, &m, OBJ_PATH, IFACE, "Suggestions") >= 0 &&
        sd_bus_message_set_destination(m, pending.sender) >= 0) {
        sd_bus_message_append(m, "u", pending.serial);
        sd_bus_message_open_container(m, 'a', "s");
        for (int i = 0; i < res.n; i++) sd_bus_message_append(m, "s", res.word[i]);
        sd_bus_message_close_container(m);
        sd_bus_message_append(m, "is", (int32_t)res.autocorrect, res.typed);
        int r = sd_bus_send(bus, m, NULL);
        if (r < 0) fprintf(stderr, "a13-words: send: %s\n", strerror(-r));
    }
    sd_bus_message_unref(m);
    explicit_bzero(&res, sizeof res);
    drop_pending_text();
}

static void on_signal(int s) { quit = 1; }

int main(int argc, char **argv)
{
    const char *xdg = getenv("XDG_DATA_HOME"), *home = getenv("HOME");
    snprintf(data_path, sizeof data_path, "/usr/share/a13-words/words.a13w");
    if (xdg && *xdg) snprintf(learned_path, sizeof learned_path, "%s/a13-words/learned.txt", xdg);
    else snprintf(learned_path, sizeof learned_path, "%s/.local/share/a13-words/learned.txt", home ? home : "/tmp");
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--data") && i + 1 < argc) snprintf(data_path, sizeof data_path, "%s", argv[++i]);
        else if (!strcmp(argv[i], "--learned") && i + 1 < argc) snprintf(learned_path, sizeof learned_path, "%s", argv[++i]);
        else if (!strcmp(argv[i], "--idle-exit") && i + 1 < argc) idle_exit_s = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--version")) { puts(VERSION); return 0; }
        else {
            fprintf(stderr, "usage: %s [--data FILE] [--learned FILE] [--idle-exit SECONDS]\n", argv[0]);
            return 2;
        }
    }
    E = a13w_open(data_path, learned_path);
    if (!E) return 1;

    struct sigaction sa = { .sa_handler = on_signal };   /* no SA_RESTART: wake the poll */
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);

    int r = sd_bus_open_user(&bus);
    if (r < 0) { fprintf(stderr, "a13-words: no session bus: %s\n", strerror(-r)); return 1; }
    r = sd_bus_add_object_vtable(bus, NULL, OBJ_PATH, IFACE, vtable, NULL);
    if (r < 0) { fprintf(stderr, "a13-words: vtable: %s\n", strerror(-r)); return 1; }
    r = sd_bus_request_name(bus, BUS_NAME, 0);
    if (r < 0) { fprintf(stderr, "a13-words: could not own %s: %s\n", BUS_NAME, strerror(-r)); return 1; }

    last_call = now_s();
    double exit_at = 0;
    while (!quit) {
        /* read everything queued; Suggest only records the newest request */
        do {
            sd_bus_message *msg = NULL;
            r = sd_bus_process(bus, &msg);
            if (msg) { last_call = now_s(); sd_bus_message_unref(msg); }
        } while (r > 0 && !quit);
        if (r < 0) { fprintf(stderr, "a13-words: bus: %s\n", strerror(-r)); break; }
        if (pending.set) { answer_pending(); continue; }
        sd_bus_flush(bus);

        double t = now_s(), next = t + 3600;
        if (save_at) { if (t >= save_at) { save_at = 0; if (a13w_save(E)) fprintf(stderr, "a13-words: could not save\n"); } else if (save_at < next) next = save_at; }
        if (exit_at) { if (t >= exit_at) break; if (exit_at < next) next = exit_at; }
        else if (idle_exit_s > 0) {
            double idle_at = last_call + idle_exit_s;
            if (t >= idle_at) {
                /* give the name back first, so a new call starts a fresh instance */
                sd_bus_release_name(bus, BUS_NAME);
                exit_at = t + 0.2;
                continue;
            }
            if (idle_at < next) next = idle_at;
        }
        r = sd_bus_wait(bus, (uint64_t)((next - t) * 1e6) + 1000);
        if (r < 0 && r != -EINTR) { fprintf(stderr, "a13-words: wait: %s\n", strerror(-r)); break; }
    }
    sd_bus_flush(bus);
    sd_bus_flush_close_unref(bus);
    drop_pending_text();
    a13w_close(E);            /* saves the learned list */
    return 0;
}
