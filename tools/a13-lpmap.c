// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * The device-mapper table of a logical partition inside Android's `super`,
 * for dmsetup: Samsung's vendor partition (firmware, calibration configs)
 * lives there, and Ubuntu reads it in place without copying anything.
 *
 *   a13-lpmap SUPER NAME     → "0 N linear SUPER OFFSET" lines, in sectors
 *   a13-lpmap SUPER          → the partition names
 *
 *   dmsetup create --readonly vendor --table "$(a13-lpmap /dev/disk/by-partlabel/super vendor)"
 *
 * The format is AOSP's liblp (see tools/lpunpack.py): the geometry at 4096,
 * the primary metadata of slot 0 at 4096 + 2 * 4096.
 */
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define GEOMETRY_MAGIC 0x616C4467
#define HEADER_MAGIC 0x414C5030
#define METADATA_OFF (4096 + 4096 * 2)

static uint32_t u32(const unsigned char *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }
static uint64_t u64(const unsigned char *p) { return u32(p) | (uint64_t)u32(p + 4) << 32; }

static void die(const char *m)
{
	fprintf(stderr, "a13-lpmap: %s\n", m);
	exit(1);
}

int main(int argc, char **argv)
{
	unsigned char g[4096], h[256];
	if (argc < 2 || argc > 3)
		die("usage: a13-lpmap SUPER [NAME]");
	int fd = open(argv[1], O_RDONLY);
	if (fd < 0)
		die("cannot open SUPER");
	if (pread(fd, g, sizeof g, 4096) != sizeof g || u32(g) != GEOMETRY_MAGIC)
		die("no liblp geometry at 4096");
	if (pread(fd, h, sizeof h, METADATA_OFF) != sizeof h || u32(h) != HEADER_MAGIC)
		die("no liblp metadata header");
	uint32_t hsize = u32(h + 8), tsize = u32(h + 44);
	unsigned char *t = malloc(tsize);
	if (!t || pread(fd, t, tsize, METADATA_OFF + hsize) != (ssize_t)tsize)
		die("cannot read the metadata tables");
	/* descriptors: partitions, extents, groups, block devices; {offset, count, entry size} */
	const unsigned char *pd = h + 80, *ed = h + 92;
	uint32_t poff = u32(pd), pn = u32(pd + 4), psz = u32(pd + 8);
	uint32_t eoff = u32(ed), en = u32(ed + 4), esz = u32(ed + 8);
	if ((uint64_t)poff + (uint64_t)pn * psz > tsize || (uint64_t)eoff + (uint64_t)en * esz > tsize)
		die("metadata tables out of range");

	int found = 0;
	for (uint32_t i = 0; i < pn; i++) {
		const unsigned char *p = t + poff + i * psz;
		char name[37];
		memcpy(name, p, 36);
		name[36] = 0;
		if (argc == 2) {
			puts(name);
			continue;
		}
		if (strcmp(name, argv[2]))
			continue;
		uint32_t first = u32(p + 40), num = u32(p + 44);
		if ((uint64_t)first + num > en)
			die("extent index out of range");
		uint64_t at = 0;
		for (uint32_t k = first; k < first + num; k++) {
			const unsigned char *e = t + eoff + k * esz;
			uint64_t nsec = u64(e), data = u64(e + 12);
			uint32_t type = u32(e + 8);
			if (type == 0)
				printf("%llu %llu linear %s %llu\n", (unsigned long long)at,
				       (unsigned long long)nsec, argv[1], (unsigned long long)data);
			else
				printf("%llu %llu zero\n", (unsigned long long)at, (unsigned long long)nsec);
			at += nsec;
		}
		found = 1;
	}
	if (argc == 3 && !found)
		die("no such partition");
	return 0;
}
