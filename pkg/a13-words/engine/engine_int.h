/* SPDX-License-Identifier: GPL-2.0-or-later */
/* Internal structures shared by engine.c and learn.c (own code). */
#ifndef A13W_ENGINE_INT_H
#define A13W_ENGINE_INT_H
#include <stdint.h>
#include <time.h>
#include "engine.h"
#include "text.h"

#define W_BOS 0
#define W_NUM 1
#define W_UNK 2
#define WF_CAP   1
#define WF_LAT   2
#define WF_UPPER 4

#define L_MAX     5000          /* learned words kept               */
#define L_CAP     8192          /* hash slots (power of two)        */
#define L_BLOCKED (-1)          /* ForgetWord: never suggest        */

typedef struct {
    uint8_t  w[A13W_MAXLEN + 1];   /* letter codes, 0-terminated    */
    uint8_t  len;                  /* 0 = empty slot                */
    int32_t  count;                /* uses, or L_BLOCKED            */
    int32_t  wid;                  /* vocabulary id, or -1 (OOV)    */
    int32_t  cap;                  /* + typed with a capital, - not */
} lslot;

typedef struct {
    lslot   *t;
    int      used;
    long     total;                /* sum of counts                 */
    int      dirty;
    char    *path;
    struct timespec mtime;         /* of our last load or save      */
    int      had_file;
} learned;

struct a13w {
    const uint8_t  *map;
    size_t          maplen;
    uint32_t        nw, nn, nbi, ntc, ntri, nru;
    const uint32_t *woff;
    const uint8_t  *pool;
    const uint8_t  *wflags;
    const uint16_t *wq;
    const uint32_t *tchild, *twc;
    const uint8_t  *tn, *tq;
    const uint32_t *bioff, *bi;
    const uint32_t *tc1off, *tc2;
    const uint32_t *toff, *tri;
    float           sub[NCODES][NCODES];
    float           near_[NCODES][NCODES]; /* 1 if neighbouring keys */
    a13w_params     p;
    learned         L;
};

/* learn.c */
int      learned_init(a13w *e, const char *path);
void     learned_free(a13w *e);
lslot   *learned_find(a13w *e, const uint8_t *codes, int len);
int      engine_lookup_codes(a13w *e, const uint8_t *codes, int len);   /* engine.c */
#endif
