// SPDX-License-Identifier: GPL-2.0-or-later
/* a13-words engine: data mapping, typo-tolerant trie search, n-gram ranking.
 * Own code. See engine.h for the model. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include "engine_int.h"

#define INF      1e9f
#define MAXIN    A13W_MAXLEN
#define MAXDEPTH (A13W_MAXLEN + 1)
#define POOLMAX  64
#define SRC_TRIE 1
#define SRC_CTX  2
#define SRC_LRN  4
#define SRC_SWAP 8
#define LEARN_BIT 0x80000000u

/* ---- costs ------------------------------------------------------------------- */
#define C_TRANS     0.65f
#define C_OMIT      0.90f   /* a letter of the word the user did not type    */
#define C_OMIT_SOFT 0.55f   /* ь, ъ                                           */
#define C_OMIT_DBL  0.45f   /* one of a doubled letter                        */
#define C_OMIT_HYPH 0.40f
#define C_EXTRA     1.00f   /* a typed letter that is not in the word         */
#define C_EXTRA_DBL 0.45f   /* the same key twice                             */
#define C_EXTRA_NB  0.60f   /* a neighbour of the key before or after         */

static const char *RU_ROWS[3] = { "йцукенгшщзх", "фывапролджэ", " ячсмитьбю" };
static const char *EN_ROWS[3] = { "qwertyuiop", "asdfghjkl", "zxcvbnm" };
static const float EN_X0[3] = { 0, 0.5f, 1.5f };
#define ROW_H 1.4f          /* key height / key width on the phone */

static void key_xy(const char *rows[3], const float *x0, uint32_t want, float *x, float *y)
{
    for (int r = 0; r < 3; r++) {
        const unsigned char *s = (const unsigned char *)rows[r];
        int i = 0, k = 0, len = (int)strlen(rows[r]);
        while (i < len) {
            uint32_t cp; i += utf8_dec(s + i, len - i, &cp);
            if (cp == want) { *x = (x0 ? x0[r] : 0) + k; *y = r * ROW_H; return; }
            k++;
        }
    }
    *x = -100; *y = -100;
}

static void set_min(a13w *e, int a, int b, float c)
{
    if (c < e->sub[a][b]) e->sub[a][b] = c;
    if (c < e->sub[b][a]) e->sub[b][a] = c;
}

static void build_costs(a13w *e)
{
    float kx[NCODES], ky[NCODES];
    for (int c = 0; c < NCODES; c++) { kx[c] = -100; ky[c] = -100; }
    for (int c = C_RU_FIRST; c <= C_RU_LAST; c++)
        key_xy(RU_ROWS, NULL, code_cp(c, 0), &kx[c], &ky[c]);
    for (int c = C_EN_FIRST; c <= C_EN_LAST; c++)
        key_xy(EN_ROWS, EN_X0, code_cp(c, 0), &kx[c], &ky[c]);
    /* ъ is a long press on ь's neighbour; place it on х */
    kx[28] = 10; ky[28] = 0;
    for (int a = 0; a < NCODES; a++)
        for (int b = 0; b < NCODES; b++) {
            float c;
            if (a == b) c = 0;
            else if (!C_IS_LETTER(a) || !C_IS_LETTER(b)) c = 1.0f;
            else if (C_IS_RU(a) != C_IS_RU(b)) c = 9.0f;
            else {
                float dx = kx[a] - kx[b], dy = ky[a] - ky[b];
                float d = sqrtf(dx * dx + dy * dy);
                c = d <= 1.8f ? 0.25f + 0.2f * d : 1.0f;
                e->near_[a][b] = d <= 1.8f;
            }
            e->sub[a][b] = c;
        }
    /* Russian spelling slips (unstressed vowels, voicing, soft/hard sign) */
    static const char *pairs[] = { "оа", "еи", "иы", "еэ", "ея", "ьъ", "шщ", "зс", "дт",
                                   "бп", "гк", "вф", "жш", "цс", NULL };
    static const float pc[] = { 0.55f, 0.6f, 0.7f, 0.6f, 0.75f, 0.3f, 0.5f, 0.7f, 0.75f,
                                0.75f, 0.75f, 0.75f, 0.75f, 0.8f };
    for (int i = 0; pairs[i]; i++) {
        const unsigned char *s = (const unsigned char *)pairs[i];
        uint32_t a, b; int k = utf8_dec(s, 4, &a); utf8_dec(s + k, 4, &b);
        set_min(e, cp_code(a), cp_code(b), pc[i]);
    }
}

static inline float omit_cost(int c, int prev)
{
    if (c == prev) return C_OMIT_DBL;
    if (c == 28 || c == 30) return C_OMIT_SOFT;          /* ъ ь */
    if (c == C_HYPHEN || c == C_APOS) return C_OMIT_HYPH;
    return C_OMIT;
}

/* ---- data --------------------------------------------------------------------- */
static uint32_t rd32(const uint8_t *p) { uint32_t v; memcpy(&v, p, 4); return v; }
static uint64_t rd64(const uint8_t *p) { uint64_t v; memcpy(&v, p, 8); return v; }

void a13w_default_params(a13w_params *p)
{
    p->alpha = 4.0f;
    p->lam3 = 0.45f;
    p->lam2 = 0.35f;
    p->beta = 0.25f;
    p->oov_lnp = -16.0f;
    p->ac_margin = 1.0f;
    p->swap_cost = 1.2f;
    p->pool = 12;
    p->budget_mid = 1.0f;
    p->budget_long = 1.3f;
    p->short_fuzzy = 3.0f;
}

a13w *a13w_open(const char *path, const char *learned_path)
{
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) { perror(path); return NULL; }
    struct stat st;
    if (fstat(fd, &st) < 0 || st.st_size < 256) { close(fd); return NULL; }
    const uint8_t *m = mmap(NULL, (size_t)st.st_size, PROT_READ, MAP_SHARED, fd, 0);
    close(fd);
    if (m == MAP_FAILED) { perror("mmap"); return NULL; }
    if (memcmp(m, "A13WORD1", 8) || rd32(m + 8) != 2) {
        fprintf(stderr, "%s: not an a13-words v2 file\n", path);
        munmap((void *)m, (size_t)st.st_size); return NULL;
    }
    a13w *e = calloc(1, sizeof *e);
    e->map = m; e->maplen = (size_t)st.st_size;
    e->nw = rd32(m + 12); e->nn = rd32(m + 16); e->nbi = rd32(m + 20);
    e->ntc = rd32(m + 24); e->ntri = rd32(m + 28); e->nru = rd32(m + 32);
    uint64_t off[15];
    for (int i = 0; i < 15; i++) off[i] = rd64(m + 36 + 8 * i);
    if (off[14] != (uint64_t)st.st_size) {
        fprintf(stderr, "%s: size mismatch\n", path);
        munmap((void *)m, e->maplen); free(e); return NULL;
    }
    e->woff = (const uint32_t *)(m + off[0]);
    e->pool = m + off[1];
    e->wflags = m + off[2];
    e->wq = (const uint16_t *)(m + off[3]);
    e->tchild = (const uint32_t *)(m + off[4]);
    e->twc = (const uint32_t *)(m + off[5]);
    e->tn = m + off[6];
    e->tq = m + off[7];
    e->bioff = (const uint32_t *)(m + off[8]);
    e->bi = (const uint32_t *)(m + off[9]);
    e->tc1off = (const uint32_t *)(m + off[10]);
    e->tc2 = (const uint32_t *)(m + off[11]);
    e->toff = (const uint32_t *)(m + off[12]);
    e->tri = (const uint32_t *)(m + off[13]);
    madvise((void *)m, e->maplen, MADV_RANDOM);
    build_costs(e);
    a13w_default_params(&e->p);
    learned_init(e, learned_path);
    return e;
}

void a13w_close(a13w *e)
{
    if (!e) return;
    a13w_save(e);
    learned_free(e);
    munmap((void *)e->map, e->maplen);
    free(e);
}

a13w_params *a13w_params_of(a13w *e) { return &e->p; }
uint32_t a13w_nwords(a13w *e) { return e->nw; }

int engine_lookup_codes(a13w *e, const uint8_t *c, int len)
{
    uint32_t node = 0;
    for (int i = 0; i < len; i++) {
        uint32_t f = e->tchild[node], k = e->tn[node], j;
        for (j = 0; j < k; j++)
            if ((int)(e->twc[f + j] >> 24) == c[i]) break;
        if (j == k) return -1;
        node = f + j;
    }
    uint32_t w = e->twc[node] & 0xFFFFFF;
    return w ? (int)w - 1 : -1;
}

/* ---- input parsing ----------------------------------------------------------- */
typedef struct {
    int      n;                     /* typed letters (codes), -1 = no word possible */
    uint8_t  in[MAXIN + 1];
    uint8_t  up[MAXIN + 1];         /* typed upper case                            */
    uint8_t  yo[MAXIN + 1];         /* typed ё                                     */
    char     typed[A13W_WORDBYTES];
    int      ctx1, ctx2;            /* previous word, the one before (ids)         */
    int      ctx_lat;               /* the previous word is Latin                  */
} parsed;

static int is_sentence_end(uint32_t cp)
{
    return cp == '.' || cp == '!' || cp == '?' || cp == 0x2026 || cp == '\n';
}

static void parse_before(a13w *e, const char *before, parsed *P)
{
    const unsigned char *s = (const unsigned char *)before;
    int len = (int)strlen(before), start = len > 256 ? len - 256 : 0;
    while (start < len && (s[start] & 0xC0) == 0x80) start++;
    uint32_t cp[260]; int ncp = 0;
    for (int i = start; i < len && ncp < 258;) i += utf8_dec(s + i, len - i, &cp[ncp++]);

    memset(P, 0, sizeof *P);
    P->ctx1 = P->ctx2 = W_BOS;
    int j = ncp;
    while (j > 0 && cp_code(cp[j - 1])) j--;
    while (j < ncp && !C_IS_LETTER(cp_code(cp[j]))) j++;   /* no leading - or ' */
    int wl = ncp - j;
    if (wl > MAXIN) { P->n = -1; return; }
    char *o = P->typed;
    for (int k = 0; k < wl; k++) {
        P->in[k] = (uint8_t)cp_code(cp[j + k]);
        P->up[k] = (uint8_t)cp_is_upper(cp[j + k]);
        P->yo[k] = (uint8_t)cp_is_yo(cp[j + k]);
        o += utf8_enc(cp[j + k], o);
    }
    *o = 0;
    P->n = wl;
    /* context: up to two tokens back, within the sentence */
    int got = 0, k = j;
    int ids[2] = { W_BOS, W_BOS };
    while (got < 2) {
        while (k > 0 && !cp_code(cp[k - 1]) && !(cp[k - 1] >= '0' && cp[k - 1] <= '9') &&
               !is_sentence_end(cp[k - 1]))
            k--;
        if (k == 0 || is_sentence_end(cp[k - 1])) break;
        if (cp[k - 1] >= '0' && cp[k - 1] <= '9') {
            while (k > 0 && ((cp[k - 1] >= '0' && cp[k - 1] <= '9') ||
                             ((cp[k - 1] == '.' || cp[k - 1] == ',' || cp[k - 1] == ':') &&
                              k > 1 && cp[k - 2] >= '0' && cp[k - 2] <= '9')))
                k--;
            ids[got++] = W_NUM;
            continue;
        }
        int end = k;
        while (k > 0 && cp_code(cp[k - 1])) k--;
        uint8_t c[MAXIN + 1]; int n = 0, b = k;
        while (b < end && !C_IS_LETTER(cp_code(cp[b]))) b++;
        while (end > b && !C_IS_LETTER(cp_code(cp[end - 1]))) end--;
        for (int q = b; q < end && n <= MAXIN; q++) c[n++] = (uint8_t)cp_code(cp[q]);
        int id = (n > 0 && n <= MAXIN) ? engine_lookup_codes(e, c, n) : -1;
        if (got == 0) P->ctx_lat = n > 0 && C_IS_EN(c[0]);
        ids[got++] = id < 0 ? W_UNK : id;
    }
    P->ctx1 = ids[0];
    P->ctx2 = got >= 1 ? ids[1] : W_BOS;
}

/* ---- the DP -------------------------------------------------------------------- */
typedef struct {
    uint32_t id;           /* word id, or LEARN_BIT | slot */
    float    pcost, fcost; /* typed vs. word prefix, vs. whole word */
    float    uscore;       /* unigram score used for pooling        */
    float    score;
    uint8_t  src;
} cand;

typedef struct {
    a13w   *e;
    int     n;
    const uint8_t *in;
    float   extra[MAXIN + 1];
    float   budget;
    float   rows[MAXDEPTH + 1][MAXIN + 1];
    float   rmin[MAXDEPTH + 1];
    int     lo[MAXDEPTH + 1], hi[MAXDEPTH + 1];
    uint8_t path[MAXDEPTH + 1];
    cand    pool[POOLMAX];
    int     np, poolmax;
    float   worst;
    long    visited;
    uint8_t src;
} S;

static void setup_extra(a13w *e, S *s)
{
    for (int i = 1; i <= s->n; i++) {
        int x = s->in[i - 1];
        float c = C_EXTRA;
        int pv = i >= 2 ? s->in[i - 2] : -1, nx = i < s->n ? s->in[i] : -1;
        if (x == pv) c = C_EXTRA_DBL;
        else if ((pv >= 0 && e->near_[x][pv]) || (nx >= 0 && e->near_[x][nx])) c = C_EXTRA_NB;
        else if (x == 28 || x == 30) c = C_EXTRA_NB;
        s->extra[i] = c;
    }
}

/* One DP row: r (depth+1) from p (depth) and pp (depth-1) for path letter c.
 * Banded: only cells that can still be within the budget are computed; a row
 * keeps [lo, hi] and BIG sentinels just outside it. Returns the row minimum. */
#define BIG 1e6f
static inline float dp_row(S *s, int depth, int c, int pc)
{
    const float *p = s->rows[depth], *pp = depth ? s->rows[depth - 1] : NULL;
    float *r = s->rows[depth + 1];
    const float *sub = s->e->sub[c], B = s->budget;
    int plo = s->lo[depth], phi = s->hi[depth], n = s->n;
    int pplo = depth ? s->lo[depth - 1] : 1, pphi = depth ? s->hi[depth - 1] : 0;
    float om = omit_cost(c, pc), mn = BIG;
    int lo = n + 1, hi = -1;
    if (plo > phi) { s->lo[depth + 1] = 1; s->hi[depth + 1] = 0; return BIG; }
    for (int i = plo; i <= n; i++) {
        float v = BIG, t;
        if (i <= phi + 1) {
            if (i >= 1) v = p[i - 1] + sub[s->in[i - 1]];
            if (i <= phi) { t = p[i] + om; if (t < v) v = t; }
        }
        if (i > plo) { t = r[i - 1] + s->extra[i]; if (t < v) v = t; }
        if (i >= 2 && depth >= 1 && s->in[i - 1] == pc && s->in[i - 2] == c && c != pc &&
            i - 2 >= pplo && i - 2 <= pphi) {
            t = pp[i - 2] + C_TRANS; if (t < v) v = t;
        }
        r[i] = v;
        if (v <= B) { if (i < lo) lo = i; hi = i; }
        if (v < mn) mn = v;
        if (i > phi + 1 && v > B) break;
    }
    if (lo > hi) { s->lo[depth + 1] = 1; s->hi[depth + 1] = 0; return mn; }
    if (lo >= 1) r[lo - 1] = BIG;
    if (hi + 1 <= n) r[hi + 1] = BIG;
    s->lo[depth + 1] = lo; s->hi[depth + 1] = hi;
    return mn;
}

/* r[n] of a row, BIG when outside its band */
static inline float row_end(S *s, int depth)
{
    return s->hi[depth] == s->n ? s->rows[depth][s->n] : BIG;
}

static void pool_add(S *s, uint32_t id, float pcost, float fcost, float us)
{
    for (int i = 0; i < s->np; i++)
        if (s->pool[i].id == id) {
            if (us > s->pool[i].uscore) { s->pool[i].uscore = us; s->pool[i].pcost = pcost; }
            if (fcost < s->pool[i].fcost) s->pool[i].fcost = fcost;
            s->pool[i].src |= s->src;
            return;
        }
    int slot;
    if (s->np < s->poolmax) slot = s->np++;
    else {
        if (us <= s->worst) return;
        slot = 0;
        for (int i = 1; i < s->np; i++)
            if (s->pool[i].uscore < s->pool[slot].uscore) slot = i;
    }
    s->pool[slot] = (cand){ id, pcost, fcost, us, 0, s->src };
    if (s->np == s->poolmax) {
        float w = INF;
        for (int i = 0; i < s->np; i++) if (s->pool[i].uscore < w) w = s->pool[i].uscore;
        s->worst = w;
    }
}

static void dfs(S *s, uint32_t node, int d, float best_end)
{
    a13w *e = s->e;
    uint32_t first = e->tchild[node], cnt = e->tn[node];
    float alpha = e->p.alpha;
    for (uint32_t k = 0; k < cnt; k++) {
        uint32_t ch = first + k;
        float qb = e->tq[ch] * (1.0f / 16);
        if (s->np == s->poolmax && -qb <= s->worst) break;   /* siblings are sorted */
        s->visited++;
        int c = (int)(e->twc[ch] >> 24);
        float mn = dp_row(s, d, c, d ? s->path[d - 1] : 0);
        float rn = row_end(s, d + 1);
        s->path[d] = (uint8_t)c;
        float be = rn < best_end ? rn : best_end;
        float lb = mn;
        if (d && s->rmin[d] + C_TRANS < lb) lb = s->rmin[d] + C_TRANS;
        if (be < lb) lb = be;
        if (lb > s->budget) continue;
        if (s->np == s->poolmax && -qb - alpha * lb <= s->worst) continue;
        s->rmin[d + 1] = mn;
        uint32_t w = e->twc[ch] & 0xFFFFFF;
        if (w && be <= s->budget)
            pool_add(s, w - 1, be, rn, -e->wq[w - 1] * (1.0f / 256) - alpha * be);
        if (d + 1 < MAXDEPTH && e->tn[ch])
            dfs(s, ch, d + 1, be);
    }
}

static void root_row(S *s)
{
    float *r = s->rows[0];
    s->lo[0] = 0; s->hi[0] = 0; r[0] = 0;
    for (int i = 1; i <= s->n; i++) {
        r[i] = r[i - 1] + s->extra[i];
        if (r[i] <= s->budget) s->hi[0] = i;
    }
    if (s->hi[0] + 1 <= s->n) r[s->hi[0] + 1] = BIG;
}

static void search_trie(S *s)
{
    s->rmin[0] = 0;
    /* the exact prefix first: its completions make the bound tight for the
     * typo-tolerant pass that follows */
    float b = s->budget;
    s->budget = 0;
    root_row(s);
    dfs(s, 0, 0, row_end(s, 0));
    s->budget = b;
    if (b > 0) { root_row(s); dfs(s, 0, 0, row_end(s, 0)); }
}

/* the DP against one word (context and learned candidates) */
static int match_word(S *s, const uint8_t *w, float *pcost, float *fcost)
{
    root_row(s);
    float best = row_end(s, 0);
    int d = 0;
    for (; w[d] && d < MAXDEPTH; d++) {
        float mn = dp_row(s, d, w[d], d ? w[d - 1] : 0);
        float rn = row_end(s, d + 1);
        if (rn < best) best = rn;
        if (mn > s->budget && best > s->budget) return 0;
    }
    *pcost = best;
    *fcost = row_end(s, d);
    return best <= s->budget;
}

static float budget_for(a13w *e, int n)
{
    static const float b[] = { 0, 0, 0.5f, 0.75f, 1.0f };
    return n < 5 ? b[n] : n < 7 ? e->p.budget_mid : e->p.budget_long;
}

/* ---- n-gram lists -------------------------------------------------------------- */
typedef struct { const uint32_t *b, *t; int nb, nt; } ctxlists;

static void get_lists(a13w *e, int c2, int c1, ctxlists *L)
{
    memset(L, 0, sizeof *L);
    if (c1 == W_UNK) return;
    L->b = e->bi + e->bioff[c1];
    L->nb = (int)(e->bioff[c1 + 1] - e->bioff[c1]);
    if (c2 == W_UNK || c1 == W_BOS) return;
    uint32_t lo = e->tc1off[c1], hi = e->tc1off[c1 + 1], end = hi;
    while (lo < hi) {
        uint32_t mid = (lo + hi) / 2;
        if (e->tc2[mid] < (uint32_t)c2) lo = mid + 1; else hi = mid;
    }
    if (lo < end && e->tc2[lo] == (uint32_t)c2) {
        L->t = e->tri + e->toff[lo];
        L->nt = (int)(e->toff[lo + 1] - e->toff[lo]);
    }
}

static float list_p(const uint32_t *l, int n, uint32_t w)
{
    for (int i = 0; i < n; i++)
        if ((l[i] >> 12) == w) return expf(-(float)(l[i] & 4095) * (1.0f / 128));
    return 0;
}

/* ---- scoring and output ------------------------------------------------------- */
static const uint8_t *cand_codes(a13w *e, const cand *c, uint8_t *buf)
{
    if (c->id & LEARN_BIT) return e->L.t[c->id & ~LEARN_BIT].w;
    const uint8_t *w = e->pool + e->woff[c->id];
    (void)buf;
    return w;
}

static float user_p(a13w *e, const uint8_t *codes, int *blocked)
{
    *blocked = 0;
    if (!e->L.used) return 0;
    lslot *sl = learned_find(e, codes, (int)strlen((const char *)codes));
    if (!sl) return 0;
    if (sl->count == L_BLOCKED) { *blocked = 1; return 0; }
    return (float)sl->count / (float)(e->L.total + 500);
}

static int s_n_typed;

static void score_cand(a13w *e, cand *c, const ctxlists *L, int has_ctx)
{
    uint8_t buf[A13W_MAXLEN + 1];
    const uint8_t *codes = cand_codes(e, c, buf);
    int blocked;
    float pu = user_p(e, codes, &blocked);
    if (blocked) { c->score = -INF; return; }
    float p1 = 0;
    if (!(c->id & LEARN_BIT)) p1 = expf(-e->wq[c->id] * (1.0f / 256));
    else if (e->L.t[c->id & ~LEARN_BIT].count < 2) { c->score = -INF; return; }
    p1 = (1 - e->p.beta) * p1 + e->p.beta * pu;
    float p = p1;
    if (has_ctx && !(c->id & LEARN_BIT)) {
        float p2 = list_p(L->b, L->nb, c->id);
        if (L->nt) {
            float p3 = list_p(L->t, L->nt, c->id);
            p = e->p.lam3 * p3 + e->p.lam2 * p2 + (1 - e->p.lam3 - e->p.lam2) * p1;
        } else if (L->nb) {
            float l2 = e->p.lam3 + e->p.lam2;
            p = l2 * p2 + (1 - l2) * p1;
        }
    }
    c->score = logf(p + 1e-30f) - e->p.alpha * c->pcost;
    /* a short typed prefix that is also mistyped says little: keep it cautious */
    if (c->pcost > 0 && s_n_typed <= 3) c->score -= e->p.short_fuzzy;
}

static void emit(a13w *e, const parsed *P, const uint8_t *codes, uint8_t wflags, int sentence,
                 unsigned flags, char *out)
{
    int n = P->n > 0 ? P->n : 0, len = (int)strlen((const char *)codes);
    int all_up = n >= 2, first_up = n >= 1 && P->up[0];
    for (int i = 0; i < n; i++) if (!P->up[i]) all_up = 0;
    if (n == 0 && sentence && !(flags & A13W_F_NO_AUTOCAP)) first_up = 1;
    if (wflags & WF_UPPER) all_up = 1;
    if (wflags & WF_CAP) first_up = 1;
    /* keep the typed letters when the word starts with them exactly (case, ё) */
    int keep = n <= len && !memcmp(codes, P->in, (size_t)n);
    char *o = out;
    for (int i = 0; i < len && o - out < A13W_WORDBYTES - 5; i++) {
        if (keep && i < n) {
            uint32_t cp = code_cp(codes[i], P->up[i] || all_up || (i == 0 && first_up));
            if (P->yo[i]) cp = P->up[i] || all_up || (i == 0 && first_up) ? 0x401 : 0x451;
            o += utf8_enc(cp, o);
        } else
            o += utf8_enc(code_cp(codes[i], all_up || (i == 0 && first_up)), o);
    }
    *o = 0;
}

static int cmp_score(const void *a, const void *b)
{
    float x = ((const cand *)a)->score, y = ((const cand *)b)->score;
    return x < y ? 1 : x > y ? -1 : 0;
}

/* QWERTY key -> ЙЦУКЕН key on the same place (forgot to switch the layout) */
static const char SWAP_RU[] = "фисвуапршолдьтщзйкыегмцчня";   /* for a..z */

long a13w_stat_visited;

void a13w_suggest(a13w *e, const char *before, int lang, unsigned flags, a13w_result *out)
{
    parsed P;
    memset(out, 0, sizeof *out);
    out->autocorrect = -1;
    if (flags & A13W_F_NO_SUGGEST) return;
    parse_before(e, before ? before : "", &P);
    snprintf(out->typed, sizeof out->typed, "%s", P.typed);
    if (P.n < 0) return;

    static S s;          /* the daemon is single-threaded; 10 KB off the stack */
    memset(&s.pool, 0, sizeof s.pool);
    s.e = e; s.n = P.n; s.in = P.in; s.np = 0; s.poolmax = e->p.pool > POOLMAX ? POOLMAX : e->p.pool;
    s.worst = -INF; s.visited = 0;
    int sentence = P.ctx1 == W_BOS;
    ctxlists L;
    get_lists(e, P.ctx2, P.ctx1, &L);
    int has_ctx = L.nb || L.nt;
    int lat;
    if (P.n > 0) lat = C_IS_EN(P.in[0]);
    else if (P.ctx1 > W_UNK) lat = P.ctx_lat;
    else lat = lang == A13W_LANG_EN;

    if (P.n == 0) {
        /* next word: successors of the context, then frequent words */
        s.src = SRC_CTX;
        for (int i = 0; i < L.nt && i < 24; i++)
            pool_add(&s, L.t[i] >> 12, 0, 0, -(float)(L.t[i] & 4095) / 128);
        for (int i = 0; i < L.nb && i < 24; i++)
            pool_add(&s, L.b[i] >> 12, 0, 0, -(float)(L.b[i] & 4095) / 128 - 1);
        uint32_t w0 = lat ? e->nru : W_UNK + 1, w1 = lat ? e->nw : e->nru;
        for (uint32_t w = w0; w < w1 && s.np < 8; w++) pool_add(&s, w, 0, 0, -30);
    } else {
        s.budget = budget_for(e, P.n);
        setup_extra(e, &s);
        s.src = SRC_TRIE;
        search_trie(&s);
        /* context successors that fit the typed letters */
        s.src = SRC_CTX;
        for (int pass = 0; pass < 2; pass++) {
            const uint32_t *l = pass ? L.b : L.t;
            int nl = pass ? L.nb : L.nt;
            for (int i = 0; i < nl; i++) {
                uint32_t w = l[i] >> 12;
                float pc, fc;
                if (match_word(&s, e->pool + e->woff[w], &pc, &fc))
                    pool_add(&s, w, pc, fc, 0);   /* scored below with the context */
            }
        }
        /* the user's own words: a rare vocabulary word may miss the trie pool,
         * an unknown one counts after two uses */
        s.src = SRC_LRN;
        for (int i = 0; i < L_CAP && e->L.used; i++) {
            lslot *sl = &e->L.t[i];
            if (!sl->len || sl->count < (sl->wid >= 0 ? 1 : 2)) continue;
            if (e->sub[sl->w[0]][P.in[0]] > s.budget) continue;     /* cheap first-letter test */
            float pc, fc;
            if (match_word(&s, sl->w, &pc, &fc))
                pool_add(&s, sl->wid >= 0 ? (uint32_t)sl->wid : (LEARN_BIT | (uint32_t)i), pc, fc, 0);
        }
        /* typed in Latin letters, meant in Russian */
        if (P.n >= 3 && C_IS_EN(P.in[0]) && engine_lookup_codes(e, P.in, P.n) < 0) {
            uint8_t m[MAXIN + 1]; int ok = 1;
            const unsigned char *sw = (const unsigned char *)SWAP_RU;
            for (int i = 0; i < P.n; i++) {
                if (!C_IS_EN(P.in[i])) { ok = 0; break; }
                uint32_t cp; int k = 0, idx = P.in[i] - C_EN_FIRST;
                for (int t = 0; t <= idx; t++) k += utf8_dec(sw + k, 64, &cp);
                m[i] = (uint8_t)cp_code(cp);
            }
            if (ok) {
                S *s2 = malloc(sizeof *s2);
                *s2 = s;
                s2->in = m; s2->budget = 0; s2->np = 0; s2->poolmax = 4; s2->worst = -INF;
                s2->src = SRC_SWAP;
                setup_extra(e, s2);
                search_trie(s2);
                s.src = SRC_SWAP;
                for (int i = 0; i < s2->np; i++)
                    pool_add(&s, s2->pool[i].id, e->p.swap_cost, 9, s2->pool[i].uscore);
                free(s2);
            }
        }
    }

    s_n_typed = P.n;
    for (int i = 0; i < s.np; i++) {
        score_cand(e, &s.pool[i], &L, has_ctx);
        if (P.n == 0 && !(s.pool[i].id & LEARN_BIT) &&
            (!!(e->wflags[s.pool[i].id] & WF_LAT)) != lat)
            s.pool[i].score = -INF;
    }
    a13w_stat_visited = s.visited;
    qsort(s.pool, (size_t)s.np, sizeof(cand), cmp_score);

    /* the typed word itself */
    int typed_id = P.n > 0 ? engine_lookup_codes(e, P.in, P.n) : -1;
    lslot *tl = P.n > 0 ? learned_find(e, P.in, P.n) : NULL;
    int typed_known = typed_id >= 0 || (tl && tl->count > 0);
    /* offered as typed only if it is a real word, not a rare corpus oddity */
    int typed_offer = (typed_id >= 0 && e->wq[typed_id] < 14 * 256) || (tl && tl->count > 0);

    int k = 0;
    char seen[A13W_NSUG][A13W_WORDBYTES];
    for (int i = 0; i < s.np && k < A13W_NSUG; i++) {
        if (s.pool[i].score <= -INF / 2) break;
        uint8_t buf[A13W_MAXLEN + 1];
        const uint8_t *codes = cand_codes(e, &s.pool[i], buf);
        uint8_t wf = (s.pool[i].id & LEARN_BIT) ? (e->L.t[s.pool[i].id & ~LEARN_BIT].cap > 0 ? WF_CAP : 0)
                                                : e->wflags[s.pool[i].id];
        emit(e, &P, codes, wf, sentence, flags, out->word[k]);
        int dup = 0;
        for (int j = 0; j < k; j++) if (!strcmp(seen[j], out->word[k])) dup = 1;
        if (dup) continue;
        strcpy(seen[k], out->word[k]);
        if (k == 0 && P.n >= 2 && !typed_known && !(flags & A13W_F_NO_CORRECT) &&
            !(s.pool[i].src & SRC_SWAP) && s.pool[i].fcost > 0 &&
            s.pool[i].fcost <= budget_for(e, P.n)) {
            float sc = s.pool[i].score + e->p.alpha * (s.pool[i].pcost - s.pool[i].fcost);
            if (sc > e->p.oov_lnp + e->p.ac_margin) out->autocorrect = 0;
        }
        k++;
    }
    /* a known typed word is always offered */
    if (typed_offer && k > 0) {
        int there = 0;
        for (int j = 0; j < k; j++) if (!strcmp(out->word[j], P.typed)) there = 1;
        if (!there) {
            int at = k < A13W_NSUG ? k++ : A13W_NSUG - 1;
            snprintf(out->word[at], A13W_WORDBYTES, "%s", P.typed);
        }
    }
    out->n = k;
}

int a13w_lookup(a13w *e, const char *word)
{
    parsed P;
    parse_before(e, word, &P);
    if (P.n <= 0) return -1;
    return engine_lookup_codes(e, P.in, P.n);
}
