// SPDX-License-Identifier: GPL-2.0-or-later
/* a13-words-cli: query, evaluate and benchmark the engine (own code).
 *
 *   a13-words-cli DATA query "text before the cursor" [ru|en]
 *   a13-words-cli DATA repl                 one "before" text per stdin line
 *   a13-words-cli DATA eval TESTFILE [N]    quality on held-out sentences
 *   env A13W_LEARNED=path  learned list (default: none)
 *   env A13W_PARAMS="alpha=4 lam3=.45 ..."  tunables */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "engine.h"
#include "text.h"

static double now_us(void)
{
    struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1e6 + t.tv_nsec / 1e3;
}

static void apply_params(a13w *e)
{
    const char *s = getenv("A13W_PARAMS");
    if (!s) return;
    a13w_params *p = a13w_params_of(e);
    char buf[512]; snprintf(buf, sizeof buf, "%s", s);
    for (char *tok = strtok(buf, " ,"); tok; tok = strtok(NULL, " ,")) {
        char *eq = strchr(tok, '='); if (!eq) continue;
        *eq = 0; float v = strtof(eq + 1, NULL);
        if (!strcmp(tok, "alpha")) p->alpha = v;
        else if (!strcmp(tok, "lam3")) p->lam3 = v;
        else if (!strcmp(tok, "lam2")) p->lam2 = v;
        else if (!strcmp(tok, "beta")) p->beta = v;
        else if (!strcmp(tok, "oov")) p->oov_lnp = v;
        else if (!strcmp(tok, "margin")) p->ac_margin = v;
        else if (!strcmp(tok, "pool")) p->pool = (int)v;
        else if (!strcmp(tok, "bmid")) p->budget_mid = v;
        else if (!strcmp(tok, "blong")) p->budget_long = v;
        else if (!strcmp(tok, "sfuzzy")) p->short_fuzzy = v;
    }
}

extern long a13w_stat_visited;
static void print_res(const a13w_result *r, double us)
{
    printf("typed '%s' (%ld nodes) ->", r->typed, a13w_stat_visited);
    for (int i = 0; i < r->n; i++) printf(" [%s]%s", r->word[i], r->autocorrect == i ? "*" : "");
    printf("   (%.0f us)\n", us);
}

/* case-folded comparison through the letter codes */
static void fold(const char *s, char *o)
{
    const unsigned char *u = (const unsigned char *)s; int len = (int)strlen(s);
    for (int i = 0; i < len;) {
        uint32_t cp; i += utf8_dec(u + i, len - i, &cp);
        int c = cp_code(cp);
        o += utf8_enc(c ? code_cp(c, 0) : cp, o);
    }
    *o = 0;
}

static int same(const char *a, const char *b)
{
    char x[256], y[256]; fold(a, x); fold(b, y); return !strcmp(x, y);
}

/* ---- synthetic typos (an independent noise model: plain row neighbours) ------ */
static const char *ROWS[] = { "йцукенгшщзх", "фывапролджэ", "ячсмитьбю",
                              "qwertyuiop", "asdfghjkl", "zxcvbnm", NULL };
static uint64_t rng = 88172645463325252ull;
static uint32_t rnd(void) { rng ^= rng << 13; rng ^= rng >> 7; rng ^= rng << 17; return (uint32_t)rng; }

static uint32_t neighbour(uint32_t cp)
{
    for (int r = 0; ROWS[r]; r++) {
        uint32_t k[16]; int n = 0; const unsigned char *s = (const unsigned char *)ROWS[r];
        int len = (int)strlen(ROWS[r]);
        for (int i = 0; i < len;) i += utf8_dec(s + i, len - i, &k[n++]);
        for (int i = 0; i < n; i++)
            if (k[i] == cp) {
                if (i == 0) return k[1];
                if (i == n - 1) return k[n - 2];
                return k[i + (rnd() & 1 ? 1 : -1)];
            }
    }
    return cp;
}

/* returns 0 if no typo could be made */
static int make_typo(const char *word, char *out, int *kind)
{
    uint32_t cp[64]; int n = 0; const unsigned char *s = (const unsigned char *)word;
    int len = (int)strlen(word);
    for (int i = 0; i < len && n < 60;) i += utf8_dec(s + i, len - i, &cp[n++]);
    if (n < 4) return 0;
    uint32_t r = rnd() % 100;
    int pos = 1 + (int)(rnd() % (uint32_t)(n - 1));   /* the first letter is kept */
    uint32_t o[66]; int m = 0;
    if (r < 50) {            /* neighbour key */
        *kind = 0;
        for (int i = 0; i < n; i++) o[m++] = i == pos ? neighbour(cp[i]) : cp[i];
        if (o[pos] == cp[pos]) return 0;
    } else if (r < 70) {     /* a missed key */
        *kind = 1;
        for (int i = 0; i < n; i++) if (i != pos) o[m++] = cp[i];
    } else if (r < 85) {     /* an extra neighbour key */
        *kind = 2;
        for (int i = 0; i < n; i++) { o[m++] = cp[i]; if (i == pos) o[m++] = neighbour(cp[i]); }
    } else {                 /* two letters swapped */
        *kind = 3;
        if (pos >= n - 1) pos = n - 2;
        if (cp[pos] == cp[pos + 1]) return 0;
        for (int i = 0; i < n; i++) o[m++] = cp[i];
        o[pos] = cp[pos + 1]; o[pos + 1] = cp[pos];
    }
    char *p = out;
    for (int i = 0; i < m; i++) p += utf8_enc(o[i], p);
    *p = 0;
    return 1;
}

static int cmpd(const void *a, const void *b)
{
    double x = *(const double *)a, y = *(const double *)b; return x < y ? -1 : x > y;
}

extern long a13w_stat_visited;
static int eval(a13w *e, const char *file, long maxs, int lang)
{
    FILE *f = fopen(file, "r");
    if (!f) { perror(file); return 1; }
    char line[8192];
    long tok = 0, nw1 = 0, nw3 = 0, c1[4] = {0}, c3[4] = {0}, cn[4] = {0};
    long ks_without = 0, ks_with = 0;
    long ty_ac_wrong = 0, ty_n = 0, ty_top1 = 0, ty_top3 = 0, ty_ac = 0, ty_kind[4] = {0}, ty_kind_ok[4] = {0};
    long clean_n = 0, clean_ac = 0, clean_ac_wrong = 0, oov = 0, oov_ac = 0;
    size_t tcap = 1 << 20, tn = 0;
    double *times = malloc(sizeof(double) * tcap);
    long sents = 0;
    a13w_result r;
    while (fgets(line, sizeof line, f) && (maxs <= 0 || sents < maxs)) {
        sents++;
        char *words[256]; int nw = 0;
        for (char *t = strtok(line, " \n"); t && nw < 256; t = strtok(NULL, " \n")) words[nw++] = t;
        char before[8192]; int blen = 0; before[0] = 0;
        for (int wi = 0; wi < nw; wi++) {
            const char *w = words[wi];
            int numeric = w[0] == '0' && !w[1];
            if (!numeric) {
                tok++;
                int known = a13w_lookup(e, w) >= 0;
                /* walk the word letter by letter */
                const unsigned char *u = (const unsigned char *)w; int wl = (int)strlen(w);
                int nchars = 0, pos = 0, saved_at = -1;
                char tmp[8192];
                while (1) {
                    memcpy(tmp, before, (size_t)blen); memcpy(tmp + blen, w, (size_t)pos);
                    tmp[blen + pos] = 0;
                    double t0 = now_us();
                    a13w_suggest(e, tmp, lang, 0, &r);
                    double dt = now_us() - t0;
                    if (tn < tcap) times[tn++] = dt;
                    if (getenv("A13W_SLOW") && dt > atof(getenv("A13W_SLOW"))) fprintf(stderr, "slow %.0f us %ld nodes: %s\n", dt, a13w_stat_visited, tmp);
                    int hit1 = r.n > 0 && same(r.word[0], w), hit3 = 0;
                    for (int i = 0; i < r.n; i++) if (same(r.word[i], w)) hit3 = 1;
                    if (nchars == 0) { nw1 += hit1; nw3 += hit3; }
                    if (nchars >= 1 && nchars <= 3) { c1[nchars] += hit1; c3[nchars] += hit3; cn[nchars]++; }
                    if (hit3 && saved_at < 0) saved_at = nchars;
                    if (pos >= wl) {
                        /* the whole word typed correctly: autocorrect must stay off */
                        clean_n++;
                        if (r.autocorrect >= 0) {
                            clean_ac++;
                            if (!same(r.word[r.autocorrect], w)) clean_ac_wrong++;
                        }
                        if (!known) { oov++; if (r.autocorrect >= 0) oov_ac++; }
                        break;
                    }
                    uint32_t cp; pos += utf8_dec(u + pos, wl - pos, &cp); nchars++;
                    if (saved_at >= 0 && nchars > 3) {
                        /* already reachable by a tap: skip to the end for speed */
                        pos = wl; while (0) {}
                    }
                }
                int len_chars = 0;
                for (int i = 0; i < wl;) { uint32_t cp; i += utf8_dec(u + i, wl - i, &cp); len_chars++; }
                ks_without += len_chars + 1;
                ks_with += saved_at >= 0 ? (saved_at + 1 < len_chars + 1 ? saved_at + 1 : len_chars + 1)
                                         : len_chars + 1;
                /* a typo in a known word of 4+ letters */
                char typo[256]; int kind;
                if (known && make_typo(w, typo, &kind)) {
                    memcpy(tmp, before, (size_t)blen); strcpy(tmp + blen, typo);
                    a13w_suggest(e, tmp, lang, 0, &r);
                    if (a13w_lookup(e, typo) < 0) {   /* a typo that makes another real word is not counted */
                        ty_n++; ty_kind[kind]++;
                        int h3 = 0; for (int i = 0; i < r.n; i++) if (same(r.word[i], w)) h3 = 1;
                        if (r.n > 0 && same(r.word[0], w)) ty_top1++;
                        ty_top3 += h3;
                        if (r.autocorrect >= 0 && same(r.word[r.autocorrect], w)) { ty_ac++; ty_kind_ok[kind]++; }
                        else if (r.autocorrect >= 0) ty_ac_wrong++;
                    }
                }
            }
            blen += snprintf(before + blen, sizeof before - (size_t)blen, "%s ", numeric ? "5" : w);
            if (blen > 4000) break;
        }
    }
    fclose(f);
    qsort(times, tn, sizeof(double), cmpd);
    double sum = 0; for (size_t i = 0; i < tn; i++) sum += times[i];
    printf("file %s: %ld sentences, %ld word tokens\n", file, sents, tok);
    printf("next word (no letter typed): top-1 %.1f %%, top-3 %.1f %%\n", 100.0 * nw1 / tok, 100.0 * nw3 / tok);
    for (int k = 1; k <= 3; k++)
        printf("after %d letter(s): top-1 %.1f %%, top-3 %.1f %%\n", k, 100.0 * c1[k] / cn[k], 100.0 * c3[k] / cn[k]);
    printf("keystroke savings (tap a top-3 word + space): %.1f %%\n", 100.0 * (1 - (double)ks_with / ks_without));
    printf("typos (%ld; subst/missed/extra/swap %ld/%ld/%ld/%ld): top-1 %.1f %%, top-3 %.1f %%, autocorrect right %.1f %%, wrong %.1f %%\n",
           ty_n, ty_kind[0], ty_kind[1], ty_kind[2], ty_kind[3], 100.0 * ty_top1 / ty_n, 100.0 * ty_top3 / ty_n, 100.0 * ty_ac / ty_n, 100.0 * ty_ac_wrong / ty_n);
    printf("  autocorrect right by kind: subst %.1f %%, missed %.1f %%, extra %.1f %%, swap %.1f %%\n",
           100.0 * ty_kind_ok[0] / (ty_kind[0] ? ty_kind[0] : 1), 100.0 * ty_kind_ok[1] / (ty_kind[1] ? ty_kind[1] : 1),
           100.0 * ty_kind_ok[2] / (ty_kind[2] ? ty_kind[2] : 1), 100.0 * ty_kind_ok[3] / (ty_kind[3] ? ty_kind[3] : 1));
    printf("clean words: autocorrect fired on %.2f %% (changed the word: %.2f %%); OOV %.1f %% of tokens, autocorrect on %.1f %% of them\n",
           100.0 * clean_ac / clean_n, 100.0 * clean_ac_wrong / clean_n, 100.0 * oov / clean_n, 100.0 * oov_ac / (oov ? oov : 1));
    printf("latency per call (us): mean %.1f, p50 %.1f, p90 %.1f, p99 %.1f, max %.1f (%zu calls)\n",
           sum / tn, times[tn / 2], times[tn * 9 / 10], times[tn * 99 / 100], times[tn - 1], tn);
    free(times);
    return 0;
}

int main(int argc, char **argv)
{
    if (argc < 3) {
        fprintf(stderr, "usage: %s DATA query TEXT [ru|en] | repl | eval FILE [N] [ru|en]\n", argv[0]);
        return 2;
    }
    double t0 = now_us();
    a13w *e = a13w_open(argv[1], getenv("A13W_LEARNED"));
    if (!e) return 1;
    apply_params(e);
    fprintf(stderr, "open: %.0f us, %u words, %d learned\n", now_us() - t0, a13w_nwords(e), a13w_learned_count(e));
    a13w_result r;
    if (!strcmp(argv[2], "query") && argc >= 4) {
        int lang = argc > 4 && !strcmp(argv[4], "en") ? A13W_LANG_EN : A13W_LANG_RU;
        double t = now_us();
        a13w_suggest(e, argv[3], lang, 0, &r);
        print_res(&r, now_us() - t);
    } else if (!strcmp(argv[2], "repl")) {
        char line[4096];
        while (fgets(line, sizeof line, stdin)) {
            line[strcspn(line, "\n")] = 0;
            if (!strncmp(line, "!learn ", 7)) { printf("learn %d\n", a13w_learn(e, line + 7, 0)); continue; }
            if (!strncmp(line, "!forget ", 8)) { a13w_forget_word(e, line + 8); continue; }
            if (!strcmp(line, "!save")) { printf("save %d\n", a13w_save(e)); continue; }
            double t = now_us();
            a13w_suggest(e, line, A13W_LANG_RU, 0, &r);
            print_res(&r, now_us() - t);
        }
    } else if (!strcmp(argv[2], "eval") && argc >= 4) {
        int lang = argc > 5 && !strcmp(argv[5], "en") ? A13W_LANG_EN : A13W_LANG_RU;
        eval(e, argv[3], argc > 4 ? atol(argv[4]) : 0, lang);
    } else {
        fprintf(stderr, "unknown command\n");
        return 2;
    }
    a13w_close(e);
    return 0;
}
