/* SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * The wrapper's image: wrapper.S first (the header LK reads, the kernel
 * and the DTBs in it), then lcd.c and a stack for it. All of it is in the
 * file and counts in the header's image_size: nothing to clear at start.
 * make-boot.sh gives WRAPPER_BASE.
 */
ENTRY(_start)
SECTIONS
{
	. = WRAPPER_BASE;
	.text : {
		*(.text.wrapper)
		*(.text .text.*)
		*(.rodata .rodata.*)
		*(.data .data.* .bss .bss.* COMMON)
		. = ALIGN(16);
		. += 1024;
		stack_end = .;
		_end = .;
	}
	/DISCARD/ : { *(.comment) *(.note*) *(.eh_frame*) }
}
