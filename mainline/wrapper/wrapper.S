/* SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * What LK starts in place of the kernel: it copies the mainline kernel and
 * its own DTB to where they may run and starts the kernel with that DTB.
 * LK's DTB (Samsung's, with the board's overlay and LK's fixups) is
 * ignored: LK needs it to be there, our kernel does not want it.
 *
 * LK loads this at 0x40080000 like any arm64 Image (the header below is
 * the one of Samsung's kernel), with the MMU and the caches off, x0 its
 * DTB. The kernel goes to KERNEL_LOAD (2 MB aligned, as the boot protocol
 * wants of a kernel with text_offset 0) and the DTB to DTB_LOAD, both in
 * RAM that the DTB does not reserve. The ramdisk stays where LK put it;
 * make-boot.sh writes its place and size into the DTB.
 *
 * With LKDTB_LOAD (and LKDTB_SIZE), LK's DTB is kept there for what only
 * it has: LK's copy of the efuse (/chosen/atag,devinfo). Our DTB reserves
 * that place; it gets a zero word instead when x0 is no usable DTB.
 *
 *   aarch64-linux-gnu-gcc -c -DKERNEL_LOAD=... -DDTB_LOAD=... \
 *     [-DLKDTB_LOAD=... -DLKDTB_SIZE=...] \
 *     -DKERNEL='"Image"' -DDTB='"a13.dtb"' wrapper.S
 */
	.text
	.globl	_start
_start:
	b	entry			/* code0 */
	.long	0			/* code1 */
	.quad	0x80000			/* text_offset */
	.quad	_end - _start		/* image_size */
	.quad	0xa			/* flags: little endian, 4K pages */
	.quad	0, 0, 0
	.ascii	"ARM\x64"		/* magic */
	.long	0

entry:
#ifdef LKDTB_LOAD
	/*
	 * First, before anything is written over it. With the MMU off every
	 * access must be aligned, and only RAM may be read: x0 must be in
	 * RAM, 8-byte aligned (as the boot protocol wants it), clear of the
	 * destination, and hold an FDT that fits.
	 */
	ldr	x6, =LKDTB_LOAD
	str	wzr, [x6]
	ldr	x9, =LKDTB_SIZE
	ldr	x4, =0x40000000
	cmp	x0, x4
	b.lo	9f
	ldr	x4, =0x140000000
	cmp	x0, x4
	b.hs	9f
	tst	x0, #7
	b.ne	9f
	add	x4, x0, x9
	cmp	x4, x6			/* below the destination */
	b.ls	7f
	add	x4, x6, x9
	cmp	x0, x4			/* or above it */
	b.lo	9f
7:	ldr	w7, [x0]
	ldr	w8, =0xedfe0dd0		/* FDT magic, read little-endian */
	cmp	w7, w8
	b.ne	9f
	ldr	w5, [x0, #4]		/* totalsize, big-endian */
	rev	w5, w5
	sub	x8, x9, #16
	cmp	x5, x8
	b.hi	9f
	mov	x4, x0
	add	x5, x0, x5
8:	ldp	x7, x8, [x4], #16
	stp	x7, x8, [x6], #16
	cmp	x4, x5
	b.lo	8b
9:
#endif
	adrp	x4, kernel_start
	add	x4, x4, :lo12:kernel_start
	adrp	x5, kernel_end
	add	x5, x5, :lo12:kernel_end
	ldr	x6, =KERNEL_LOAD
1:	ldp	x7, x8, [x4], #16
	stp	x7, x8, [x6], #16
	cmp	x4, x5
	b.lo	1b

	adrp	x4, dtb_start
	add	x4, x4, :lo12:dtb_start
	adrp	x5, dtb_end
	add	x5, x5, :lo12:dtb_end
	ldr	x6, =DTB_LOAD
2:	ldp	x7, x8, [x4], #16
	stp	x7, x8, [x6], #16
	cmp	x4, x5
	b.lo	2b

	dsb	sy
	ic	iallu
	dsb	sy
	isb

	ldr	x0, =DTB_LOAD
	mov	x1, xzr
	mov	x2, xzr
	mov	x3, xzr
	ldr	x4, =KERNEL_LOAD
	br	x4

	.ltorg
	.balign	16
kernel_start:
	.incbin	KERNEL
	.balign	16
kernel_end:
dtb_start:
	.incbin	DTB
	.balign	16
dtb_end:
_end:
