// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * kms-test: a DRM/KMS device by hand, with no libdrm: the first connected
 * connector at its first mode, two dumb buffers of colour bars, page flips
 * on them with events (the frame rate is printed), then the picture held
 * for a few seconds. For a13fb (KMS over mtkfb).
 *
 *   kms-test [/dev/dri/card0] [FLIPS] [HOLD_SECONDS]
 *   aarch64-linux-gnu-gcc -static -O2 -I<kernel>/include/uapi -o kms-test kms-test.c
 */
#include <drm/drm.h>
#include <drm/drm_mode.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

static int fd;

static int io(unsigned long req, void *arg, const char *what)
{
	int r;
	do
		r = ioctl(fd, req, arg);
	while (r < 0 && (errno == EINTR || errno == EAGAIN));
	if (r < 0)
		fprintf(stderr, "kms-test: %s: %s\n", what, strerror(errno));
	return r;
}

static double now(void)
{
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec + t.tv_nsec / 1e9;
}

struct buf { uint32_t handle, pitch, fb; uint64_t size; uint32_t *map; };

static int make_buf(struct buf *b, unsigned w, unsigned h, int shift)
{
	struct drm_mode_create_dumb c = { .width = w, .height = h, .bpp = 32 };
	if (io(DRM_IOCTL_MODE_CREATE_DUMB, &c, "create_dumb"))
		return -1;
	b->handle = c.handle, b->pitch = c.pitch, b->size = c.size;
	struct drm_mode_map_dumb m = { .handle = b->handle };
	if (io(DRM_IOCTL_MODE_MAP_DUMB, &m, "map_dumb"))
		return -1;
	b->map = mmap(0, b->size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, m.offset);
	if (b->map == MAP_FAILED) {
		perror("mmap");
		return -1;
	}
	static const uint32_t bars[] = { 0xffffff, 0xffff00, 0x00ffff, 0x00ff00,
					 0xff00ff, 0xff0000, 0x0000ff, 0x000000 };
	for (unsigned y = 0; y < h; y++)
		for (unsigned x = 0; x < w; x++)
			b->map[y * (b->pitch / 4) + x] = bars[(x * 8 / w + shift) % 8];
	struct drm_mode_fb_cmd f = { .width = w, .height = h, .pitch = b->pitch,
				     .bpp = 32, .depth = 24, .handle = b->handle };
	if (io(DRM_IOCTL_MODE_ADDFB, &f, "addfb"))
		return -1;
	b->fb = f.fb_id;
	return 0;
}

int main(int argc, char **argv)
{
	const char *dev = argc > 1 ? argv[1] : "/dev/dri/card0";
	int flips = argc > 2 ? atoi(argv[2]) : 120, hold = argc > 3 ? atoi(argv[3]) : 5;
	fd = open(dev, O_RDWR | O_CLOEXEC);
	if (fd < 0) {
		perror(dev);
		return 1;
	}
	uint32_t conns[8], crtcs[8], encs[8];
	struct drm_mode_card_res res = { 0 };
	if (io(DRM_IOCTL_MODE_GETRESOURCES, &res, "getresources"))
		return 1;
	res.connector_id_ptr = (uintptr_t)conns, res.count_connectors = res.count_connectors > 8 ? 8 : res.count_connectors;
	res.crtc_id_ptr = (uintptr_t)crtcs, res.count_crtcs = res.count_crtcs > 8 ? 8 : res.count_crtcs;
	res.encoder_id_ptr = (uintptr_t)encs, res.count_encoders = res.count_encoders > 8 ? 8 : res.count_encoders;
	res.fb_id_ptr = 0, res.count_fbs = 0;
	if (io(DRM_IOCTL_MODE_GETRESOURCES, &res, "getresources"))
		return 1;

	struct drm_mode_modeinfo modes[4];
	struct drm_mode_get_connector conn = { .connector_id = conns[0] };
	if (io(DRM_IOCTL_MODE_GETCONNECTOR, &conn, "getconnector"))
		return 1;
	conn.count_modes = conn.count_modes > 4 ? 4 : conn.count_modes;
	conn.modes_ptr = (uintptr_t)modes;
	conn.count_props = 0, conn.count_encoders = 0;
	if (io(DRM_IOCTL_MODE_GETCONNECTOR, &conn, "getconnector") || !conn.count_modes)
		return 1;
	struct drm_mode_modeinfo *mode = &modes[0];
	printf("connector %u, crtc %u, mode %s %ux%u\n", conns[0], crtcs[0], mode->name,
	       mode->hdisplay, mode->vdisplay);

	struct buf b[2];
	if (make_buf(&b[0], mode->hdisplay, mode->vdisplay, 0) ||
	    make_buf(&b[1], mode->hdisplay, mode->vdisplay, 4))
		return 1;

	struct drm_mode_crtc set = { .crtc_id = crtcs[0], .fb_id = b[0].fb,
				     .set_connectors_ptr = (uintptr_t)conns, .count_connectors = 1,
				     .mode = *mode, .mode_valid = 1 };
	double t = now();
	if (io(DRM_IOCTL_MODE_SETCRTC, &set, "setcrtc"))
		return 1;
	printf("setcrtc %.1f ms\n", (now() - t) * 1e3);

	t = now();
	int done = 0;
	for (int i = 0; i < flips; i++) {
		struct drm_mode_crtc_page_flip pf = { .crtc_id = crtcs[0], .fb_id = b[(i + 1) % 2].fb,
						      .flags = DRM_MODE_PAGE_FLIP_EVENT };
		if (io(DRM_IOCTL_MODE_PAGE_FLIP, &pf, "page_flip"))
			break;
		char ev[256];
		if (read(fd, ev, sizeof ev) <= 0) {
			perror("read event");
			break;
		}
		done++;
	}
	if (done)
		printf("%d flips in %.2f s: %.1f per second\n", done, now() - t, done / (now() - t));
	sleep(hold);
	return 0;
}
