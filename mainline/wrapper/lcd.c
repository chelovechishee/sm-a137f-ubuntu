// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * Which panel this phone has, for wrapper.S: Samsung builds the SM-A137F
 * with a BOE panel (Himax HX83112F) or a CSOT one (Novatek NT36672C). LK
 * reads the panel's ID and puts it on the command line in its own device
 * tree (/chosen/bootargs, "lcdtype=", decimal or 0x...). Samsung's
 * kernel takes its drivers by it; here it chooses between our two DTBs.
 *
 * Runs before the kernel with the MMU and the caches off: no unaligned
 * access (-mstrict-align), no library, only the stack wrapper.S gives.
 * tools/test-wrapper-lcd.sh runs it on the PC.
 */

#define FDT_MAGIC	0xd00dfeedu
#define FDT_BEGIN_NODE	1u
#define FDT_END_NODE	2u
#define FDT_PROP	3u
#define FDT_NOP		4u

#define LCD_CSOT	0x4bf240u

typedef unsigned int u32;
typedef unsigned char u8;

static u32 be32(const u8 *p)
{
	return (u32)p[0] << 24 | (u32)p[1] << 16 | (u32)p[2] << 8 | p[3];
}

/* the string at p (within end) is s, to its end */
static int same(const u8 *p, const u8 *end, const char *s)
{
	for (; p < end; p++, s++) {
		if (*p != (u8)*s)
			return 0;
		if (!*s)
			return 1;
	}
	return 0;
}

static u32 number(const u8 *p, const u8 *end)
{
	u32 val = 0, base = 10, digit;

	if (end - p > 2 && p[0] == '0' && (p[1] == 'x' || p[1] == 'X')) {
		base = 16;
		p += 2;
	}
	for (; p < end; p++) {
		if (*p >= '0' && *p <= '9')
			digit = *p - '0';
		else if ((*p | 0x20) >= 'a' && (*p | 0x20) <= 'f')
			digit = (*p | 0x20) - 'a' + 10;
		else
			break;
		if (digit >= base)
			break;
		val = val * base + digit;
	}
	return val;
}

/* the last lcdtype= of a command line, as the kernel takes it; 0: none */
static u32 lcdtype(const u8 *p, const u8 *end)
{
	static const char key[] = "lcdtype=";
	u32 val = 0;
	int i, start = 1;

	for (; p < end && *p; p++) {
		if (start) {
			for (i = 0; key[i]; i++)
				if (p + i >= end || p[i] != (u8)key[i])
					break;
			if (!key[i])
				val = number(p + i, end);
		}
		start = *p == ' ';
	}
	return val;
}

/*
 * 1: CSOT. 0: BOE, and whatever cannot be read, as before there were two.
 * fdt: LK's DTB as wrapper.S copied it; size: the room it has there.
 */
int lcd_is_csot(const u8 *fdt, u32 size)
{
	const u8 *p, *end, *names, *names_end;
	u32 total, off, len, name;
	int depth = 0, chosen = 0;

	if (size < 40 || be32(fdt) != FDT_MAGIC)
		return 0;
	total = be32(fdt + 4);
	if (total > size)
		return 0;
	off = be32(fdt + 8);
	len = be32(fdt + 36);
	if (off > total || len > total - off || off & 3)
		return 0;
	p = fdt + off;
	end = p + (len & ~3u);
	off = be32(fdt + 12);
	len = be32(fdt + 32);
	if (off > total || len > total - off)
		return 0;
	names = fdt + off;
	names_end = names + len;

	while (end - p >= 4) {
		u32 token = be32(p);

		p += 4;
		switch (token) {
		case FDT_BEGIN_NODE:
			depth++;
			/* /chosen, not a node of that name further down */
			if (depth == 2)
				chosen = same(p, end, "chosen");
			while (p < end && *p)
				p++;
			/* the zero, and up to the next word */
			p = fdt + (((u32)(p - fdt) + 4) & ~3u);
			break;
		case FDT_END_NODE:
			if (depth == 2 && chosen)
				return 0;
			depth--;
			break;
		case FDT_PROP:
			if (end - p < 8)
				return 0;
			len = be32(p);
			name = be32(p + 4);
			p += 8;
			if (len > (u32)(end - p))
				return 0;
			if (chosen && depth == 2 && name < (u32)(names_end - names) &&
			    same(names + name, names_end, "bootargs"))
				return lcdtype(p, p + len) == LCD_CSOT;
			p += (len + 3) & ~3u;
			break;
		case FDT_NOP:
			break;
		default:	/* the end, or no FDT */
			return 0;
		}
	}
	return 0;
}
