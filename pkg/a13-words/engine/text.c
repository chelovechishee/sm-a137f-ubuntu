// SPDX-License-Identifier: GPL-2.0-or-later
/* Letter codes and UTF-8 (own code). */
#include "text.h"

int utf8_dec(const unsigned char *s, int len, uint32_t *cp)
{
    unsigned c = s[0];
    if (c < 0x80) { *cp = c; return 1; }
    if ((c & 0xE0) == 0xC0 && len >= 2 && (s[1] & 0xC0) == 0x80) {
        *cp = ((c & 0x1F) << 6) | (s[1] & 0x3F); return 2;
    }
    if ((c & 0xF0) == 0xE0 && len >= 3 && (s[1] & 0xC0) == 0x80 && (s[2] & 0xC0) == 0x80) {
        *cp = ((c & 0x0F) << 12) | ((s[1] & 0x3F) << 6) | (s[2] & 0x3F); return 3;
    }
    if ((c & 0xF8) == 0xF0 && len >= 4 && (s[1] & 0xC0) == 0x80 && (s[2] & 0xC0) == 0x80 &&
        (s[3] & 0xC0) == 0x80) {
        *cp = ((c & 0x07) << 18) | ((s[1] & 0x3F) << 12) | ((s[2] & 0x3F) << 6) | (s[3] & 0x3F);
        return 4;
    }
    *cp = 0xFFFD; return 1;
}

int utf8_enc(uint32_t cp, char *o)
{
    if (cp < 0x80) { o[0] = (char)cp; return 1; }
    if (cp < 0x800) { o[0] = (char)(0xC0 | (cp >> 6)); o[1] = (char)(0x80 | (cp & 0x3F)); return 2; }
    if (cp < 0x10000) {
        o[0] = (char)(0xE0 | (cp >> 12)); o[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
        o[2] = (char)(0x80 | (cp & 0x3F)); return 3;
    }
    o[0] = (char)(0xF0 | (cp >> 18)); o[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
    o[2] = (char)(0x80 | ((cp >> 6) & 0x3F)); o[3] = (char)(0x80 | (cp & 0x3F)); return 4;
}

int utf8_back(const unsigned char *s, int i)
{
    int j = i - 1;
    while (j > 0 && (s[j] & 0xC0) == 0x80 && i - j < 4)
        j--;
    return j;
}

int cp_code(uint32_t cp)
{
    if (cp >= 0x430 && cp <= 0x44F) return (int)(cp - 0x430) + C_RU_FIRST;
    if (cp >= 0x410 && cp <= 0x42F) return (int)(cp - 0x410) + C_RU_FIRST;
    if (cp == 0x451 || cp == 0x401) return 6;                 /* ё -> е */
    if (cp >= 'a' && cp <= 'z') return (int)(cp - 'a') + C_EN_FIRST;
    if (cp >= 'A' && cp <= 'Z') return (int)(cp - 'A') + C_EN_FIRST;
    if (cp == '-') return C_HYPHEN;
    if (cp == '\'' || cp == 0x2019) return C_APOS;
    return 0;
}

int cp_is_upper(uint32_t cp)
{
    return (cp >= 0x410 && cp <= 0x42F) || cp == 0x401 || (cp >= 'A' && cp <= 'Z');
}

int cp_is_yo(uint32_t cp) { return cp == 0x451 || cp == 0x401; }

uint32_t code_cp(int c, int upper)
{
    if (C_IS_RU(c)) return (uint32_t)(c - C_RU_FIRST) + (upper ? 0x410 : 0x430);
    if (C_IS_EN(c)) return (uint32_t)(c - C_EN_FIRST) + (upper ? 'A' : 'a');
    if (c == C_HYPHEN) return '-';
    if (c == C_APOS) return '\'';
    return '?';
}
