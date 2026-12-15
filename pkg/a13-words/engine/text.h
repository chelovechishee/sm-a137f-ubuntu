/* SPDX-License-Identifier: GPL-2.0-or-later */
/* Letter codes and UTF-8 (own code). Must match data/build.py. */
#ifndef A13W_TEXT_H
#define A13W_TEXT_H
#include <stdint.h>

#define C_RU_FIRST 1        /* а .. я = 1 .. 32 (ё folded into е) */
#define C_RU_LAST  32
#define C_EN_FIRST 33       /* a .. z = 33 .. 58 */
#define C_EN_LAST  58
#define C_HYPHEN   59
#define C_APOS     60
#define NCODES     61

#define C_IS_RU(c) ((c) >= C_RU_FIRST && (c) <= C_RU_LAST)
#define C_IS_EN(c) ((c) >= C_EN_FIRST && (c) <= C_EN_LAST)
#define C_IS_LETTER(c) ((c) >= C_RU_FIRST && (c) <= C_EN_LAST)

/* Decode one UTF-8 code point at s (len bytes left); returns bytes used (>=1). */
int      utf8_dec(const unsigned char *s, int len, uint32_t *cp);
int      utf8_enc(uint32_t cp, char *out);           /* returns bytes written */
/* The previous code point's start before position i. */
int      utf8_back(const unsigned char *s, int i);

int      cp_code(uint32_t cp);          /* letter code, or 0                 */
int      cp_is_upper(uint32_t cp);
uint32_t code_cp(int code, int upper);  /* code back to a code point         */
int      cp_is_yo(uint32_t cp);         /* ё / Ё                             */
#endif
