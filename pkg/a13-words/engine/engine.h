/* SPDX-License-Identifier: GPL-2.0-or-later */
/* a13-words: word suggestion and autocorrection engine (own code).
 *
 * Level 1: a mmap'd frequency trie, searched with a weighted Damerau-Levenshtein
 * DP (layout-aware key-neighbour costs) under branch-and-bound.
 * Level 2: pruned bigram/trigram successor lists for next-word prediction and
 * context re-ranking (linear interpolation).
 * Local learning: word counts only (learn.c). */
#ifndef A13W_ENGINE_H
#define A13W_ENGINE_H

#include <stdint.h>
#include <stddef.h>

#define A13W_NSUG      3
#define A13W_WORDBYTES 112      /* UTF-8 bytes per returned word, with NUL */
#define A13W_MAXLEN    24       /* letters per word */

/* Field flags, sent by the keyboard with every call (INTEGRATION.md). */
enum {
    A13W_F_NO_LEARN      = 1 << 0, /* password, PIN, hidden or sensitive text  */
    A13W_F_NO_SUGGEST    = 1 << 1, /* password, PIN: nothing at all            */
    A13W_F_NO_CORRECT    = 1 << 2, /* email, URL, terminal, names: no autocorrect */
    A13W_F_NO_AUTOCAP    = 1 << 3, /* field asks for no automatic capitals     */
};

enum { A13W_LANG_AUTO = 0, A13W_LANG_RU = 1, A13W_LANG_EN = 2 };

typedef struct a13w_result {
    int  n;                                  /* number of words, 0..3          */
    char word[A13W_NSUG][A13W_WORDBYTES];    /* best first                     */
    int  autocorrect;                        /* index to put in on space, or -1 */
    char typed[A13W_WORDBYTES];              /* the current word as parsed     */
} a13w_result;

typedef struct a13w a13w;

/* Tunables; defaults from a13w_default_params(). */
typedef struct a13w_params {
    float alpha;          /* nats per unit of edit cost                         */
    float lam3, lam2;     /* interpolation weights (rest is unigram)            */
    float beta;           /* weight of the user's own counts in the unigram     */
    float oov_lnp;        /* ln P of an unknown typed string (autocorrect)      */
    float ac_margin;      /* nats the correction must win by                    */
    float swap_cost;      /* cost of a wrong-layout (QWERTY->ЙЦУКЕН) candidate  */
    int   pool;           /* trie candidates kept for re-ranking                */
    float budget_mid;     /* edit budget for 5-6 typed letters                  */
    float budget_long;    /* for 7 and more                                     */
    float short_fuzzy;    /* extra nats against a mistyped prefix of 1-3 letters */
} a13w_params;

void        a13w_default_params(a13w_params *p);
a13w       *a13w_open(const char *data_path, const char *learned_path);
void        a13w_close(a13w *e);
a13w_params *a13w_params_of(a13w *e);

/* before: the field's text before the cursor (UTF-8, any length; the last 256
 * bytes are used).  lang: A13W_LANG_*, the keyboard's current layout. */
void a13w_suggest(a13w *e, const char *before, int lang, unsigned flags,
                  a13w_result *out);

/* Learning: counts only. Returns 1 if counted. */
int  a13w_learn(a13w *e, const char *word, unsigned flags);
void a13w_forget_word(a13w *e, const char *word);   /* never suggest it again */
void a13w_forget_all(a13w *e);                      /* wipe the learned list   */
int  a13w_save(a13w *e);                            /* if dirty; 0 ok          */
int  a13w_learned_count(a13w *e);
uint32_t a13w_nwords(a13w *e);

/* For the test tool: the word as data; -1 if not in the vocabulary. */
int  a13w_lookup(a13w *e, const char *word);

#endif
