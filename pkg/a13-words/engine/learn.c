// SPDX-License-Identifier: GPL-2.0-or-later
/* The user's own words: counts only, a plain-text list (own code).
 *
 * File: one "word<TAB>count" per line, UTF-8; count -1 = never suggest.
 * Deleting the file wipes the list (noticed at the next save); editing it is
 * picked up at the next save as well. Nothing else is stored: no texts, no pairs. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "engine_int.h"

static uint32_t hash_codes(const uint8_t *c, int len)
{
    uint32_t h = 2166136261u;
    for (int i = 0; i < len; i++) { h ^= c[i]; h *= 16777619u; }
    return h;
}

lslot *learned_find(a13w *e, const uint8_t *c, int len)
{
    if (!e->L.t || len <= 0 || len > A13W_MAXLEN) return NULL;
    uint32_t h = hash_codes(c, len) & (L_CAP - 1);
    for (int probe = 0; probe < L_CAP; probe++) {
        lslot *s = &e->L.t[(h + (uint32_t)probe) & (L_CAP - 1)];
        if (!s->len) return NULL;
        if (s->len == len && !memcmp(s->w, c, (size_t)len)) return s;
    }
    return NULL;
}

static lslot *slot_for(a13w *e, const uint8_t *c, int len)
{
    uint32_t h = hash_codes(c, len) & (L_CAP - 1);
    for (int probe = 0; probe < L_CAP; probe++) {
        lslot *s = &e->L.t[(h + (uint32_t)probe) & (L_CAP - 1)];
        if (!s->len) {
            memcpy(s->w, c, (size_t)len); s->w[len] = 0; s->len = (uint8_t)len;
            s->count = 0; s->cap = 0; s->wid = engine_lookup_codes(e, c, len);
            e->L.used++;
            return s;
        }
        if (s->len == len && !memcmp(s->w, c, (size_t)len)) return s;
    }
    return NULL;
}

/* UTF-8 word -> codes; 0 if not a word we keep (digits, mixed scripts, length) */
static int to_codes(const char *word, uint8_t *c)
{
    const unsigned char *s = (const unsigned char *)word;
    int len = (int)strlen(word), n = 0, ru = 0, en = 0;
    for (int i = 0; i < len;) {
        uint32_t cp; i += utf8_dec(s + i, len - i, &cp);
        int k = cp_code(cp);
        if (!k || n >= A13W_MAXLEN) return 0;
        ru |= C_IS_RU(k); en |= C_IS_EN(k);
        c[n++] = (uint8_t)k;
    }
    while (n && !C_IS_LETTER(c[n - 1])) n--;
    if (n < 2 || (ru && en) || !C_IS_LETTER(c[0])) return 0;
    c[n] = 0;
    return n;
}

static void rehash_keep_top(a13w *e, int keep)
{
    /* keep the blocked words and the `keep` most used ones */
    lslot *old = e->L.t;
    int *cnt = malloc(sizeof(int) * L_CAP), m = 0;
    for (int i = 0; i < L_CAP; i++) if (old[i].len && old[i].count > 0) cnt[m++] = old[i].count;
    int cut = 0;
    if (m > keep) {
        /* the keep-th largest count (simple counting over small values) */
        int maxc = 0; for (int i = 0; i < m; i++) if (cnt[i] > maxc) maxc = cnt[i];
        int *hist = calloc((size_t)maxc + 2, sizeof(int));
        for (int i = 0; i < m; i++) hist[cnt[i]]++;
        int acc = 0; cut = maxc;
        while (cut > 1 && acc + hist[cut] <= keep) acc += hist[cut--];
        free(hist);
    }
    free(cnt);
    e->L.t = calloc(L_CAP, sizeof(lslot));
    e->L.used = 0; e->L.total = 0;
    for (int i = 0; i < L_CAP; i++) {
        if (!old[i].len) continue;
        if (old[i].count != L_BLOCKED && old[i].count <= cut) continue;
        lslot *s = slot_for(e, old[i].w, old[i].len);
        s->count = old[i].count;
        s->cap = old[i].cap;
        if (s->count > 0) e->L.total += s->count;
    }
    free(old);
}

static void load_file(a13w *e)
{
    memset(e->L.t, 0, sizeof(lslot) * L_CAP);
    e->L.used = 0; e->L.total = 0; e->L.had_file = 0;
    FILE *f = fopen(e->L.path, "re");
    if (!f) return;
    struct stat st;
    if (fstat(fileno(f), &st) == 0) e->L.mtime = st.st_mtim;
    e->L.had_file = 1;
    char line[256];
    while (fgets(line, sizeof line, f)) {
        char *tab = strchr(line, '\t');
        if (!tab) continue;
        *tab = 0;
        long c = strtol(tab + 1, NULL, 10);
        uint8_t codes[A13W_MAXLEN + 1];
        int n = to_codes(line, codes);
        if (!n || (c < 1 && c != L_BLOCKED)) continue;
        if (e->L.used >= L_MAX) break;
        lslot *s = slot_for(e, codes, n);
        if (!s) break;
        s->count = c > 1000000 ? 1000000 : (int32_t)c;
        uint32_t cp0; utf8_dec((const unsigned char *)line, 4, &cp0);
        s->cap = cp_is_upper(cp0) && s->count > 0 ? s->count : 0;
        if (s->count > 0) e->L.total += s->count;
    }
    fclose(f);
}

int learned_init(a13w *e, const char *path)
{
    e->L.t = calloc(L_CAP, sizeof(lslot));
    e->L.path = path ? strdup(path) : NULL;
    if (e->L.path) load_file(e);
    return 0;
}

void learned_free(a13w *e)
{
    free(e->L.t); e->L.t = NULL;
    free(e->L.path); e->L.path = NULL;
}

int a13w_learned_count(a13w *e) { return e->L.used; }

int a13w_learn(a13w *e, const char *word, unsigned flags)
{
    if (flags & (A13W_F_NO_LEARN | A13W_F_NO_SUGGEST)) return 0;
    uint8_t c[A13W_MAXLEN + 1];
    int n = to_codes(word, c);
    if (!n) return 0;
    lslot *s = learned_find(e, c, n);
    if (!s) {
        if (e->L.used >= L_MAX) rehash_keep_top(e, L_MAX * 4 / 5);
        s = slot_for(e, c, n);
        if (!s) return 0;
    }
    if (s->count == L_BLOCKED) return 0;   /* the user removed it: stays removed */
    if (s->count < 1000000) { s->count++; e->L.total++; }
    uint32_t cp0; utf8_dec((const unsigned char *)word, 4, &cp0);
    s->cap += cp_is_upper(cp0) ? 1 : -1;
    if (s->cap > s->count) s->cap = s->count;
    if (s->cap < -s->count) s->cap = -s->count;
    e->L.dirty = 1;
    return 1;
}

void a13w_forget_word(a13w *e, const char *word)
{
    uint8_t c[A13W_MAXLEN + 1];
    int n = to_codes(word, c);
    if (!n) return;
    lslot *s = learned_find(e, c, n);
    if (!s) {
        if (e->L.used >= L_MAX) rehash_keep_top(e, L_MAX * 4 / 5);
        s = slot_for(e, c, n);
        if (!s) return;
    }
    if (s->count > 0) e->L.total -= s->count;
    s->count = L_BLOCKED;
    e->L.dirty = 1;
}

void a13w_forget_all(a13w *e)
{
    memset(e->L.t, 0, sizeof(lslot) * L_CAP);
    e->L.used = 0; e->L.total = 0; e->L.dirty = 0;
    if (e->L.path) unlink(e->L.path);
    e->L.had_file = 0;
}

static int mkdirs(const char *path)
{
    char tmp[4096];
    snprintf(tmp, sizeof tmp, "%s", path);
    char *sl = strrchr(tmp, '/');
    if (!sl) return 0;
    *sl = 0;
    for (char *p = tmp + 1; *p; p++)
        if (*p == '/') { *p = 0; mkdir(tmp, 0700); *p = '/'; }
    return mkdir(tmp, 0700) == 0 || errno == EEXIST ? 0 : -1;
}

int a13w_save(a13w *e)
{
    if (!e->L.path) return 0;
    struct stat st;
    int exists = stat(e->L.path, &st) == 0;
    if (e->L.had_file && !exists) {           /* the user deleted the list: wipe */
        a13w_forget_all(e);
        return 0;
    }
    if (exists && (st.st_mtim.tv_sec != e->L.mtime.tv_sec ||
                   st.st_mtim.tv_nsec != e->L.mtime.tv_nsec)) {
        load_file(e);                          /* the user edited it: theirs wins */
        e->L.dirty = 0;
        return 0;
    }
    if (!e->L.dirty) return 0;
    if (mkdirs(e->L.path) < 0) return -1;
    char tmp[4200];
    snprintf(tmp, sizeof tmp, "%s.tmp", e->L.path);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (fd < 0) return -1;
    FILE *f = fdopen(fd, "w");
    for (int i = 0; i < L_CAP; i++) {
        lslot *s = &e->L.t[i];
        if (!s->len) continue;
        char buf[A13W_WORDBYTES], *o = buf;
        for (int k = 0; k < s->len; k++) o += utf8_enc(code_cp(s->w[k], k == 0 && s->cap > 0), o);
        *o = 0;
        fprintf(f, "%s\t%d\n", buf, s->count);
    }
    if (fflush(f) != 0 || fsync(fd) != 0) { fclose(f); unlink(tmp); return -1; }
    fclose(f);
    if (rename(tmp, e->L.path) < 0) { unlink(tmp); return -1; }
    if (stat(e->L.path, &st) == 0) e->L.mtime = st.st_mtim;
    e->L.had_file = 1;
    e->L.dirty = 0;
    return 0;
}
