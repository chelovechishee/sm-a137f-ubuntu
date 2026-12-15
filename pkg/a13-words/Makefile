# a13-words: host and aarch64 builds (own code)
# B: the build directory (image/build-rootfs.sh builds into out/a13-words/build)
B ?= build
CFLAGS ?= -O2 -g0
CFLAGS += -std=gnu11 -Wall -Wextra -Wno-unused-parameter -fPIE
LDFLAGS += -pie -Wl,-z,relro,-z,now
CORE = engine/engine.c engine/learn.c engine/text.c
HDRS = engine/engine.h engine/engine_int.h engine/text.h

HOST_PKG = pkg-config
ARM_CC = aarch64-linux-gnu-gcc
ARM_PKG = PKG_CONFIG_LIBDIR=/usr/lib/aarch64-linux-gnu/pkgconfig:/usr/share/pkgconfig pkg-config
ARM_CFLAGS = -mcpu=cortex-a55

all: $(B)/host/a13-words $(B)/host/a13-words-cli
arm: $(B)/arm64/a13-words $(B)/arm64/a13-words-cli

$(B)/host/a13-words: $(CORE) engine/daemon.c $(HDRS)
	@mkdir -p $(@D)
	$(CC) $(CFLAGS) $(shell $(HOST_PKG) --cflags libsystemd) -o $@ $(CORE) engine/daemon.c $(LDFLAGS) $(shell $(HOST_PKG) --libs libsystemd) -lm

$(B)/host/a13-words-cli: $(CORE) engine/cli.c $(HDRS)
	@mkdir -p $(@D)
	$(CC) $(CFLAGS) -o $@ $(CORE) engine/cli.c $(LDFLAGS) -lm

$(B)/arm64/a13-words: $(CORE) engine/daemon.c $(HDRS)
	@mkdir -p $(@D)
	$(ARM_CC) $(CFLAGS) $(ARM_CFLAGS) $(shell $(ARM_PKG) --cflags libsystemd) -o $@ $(CORE) engine/daemon.c $(LDFLAGS) $(shell $(ARM_PKG) --libs libsystemd) -lm
	aarch64-linux-gnu-strip $@

$(B)/arm64/a13-words-cli: $(CORE) engine/cli.c $(HDRS)
	@mkdir -p $(@D)
	$(ARM_CC) $(CFLAGS) $(ARM_CFLAGS) -o $@ $(CORE) engine/cli.c $(LDFLAGS) -lm
	aarch64-linux-gnu-strip $@

clean:
	rm -rf $(B)
.PHONY: all arm clean

# install the aarch64 build and the data into DESTDIR (an image overlay)
DATA ?= build-tmp/words.a13w
install-arm: arm
	install -D -m 755 $(B)/arm64/a13-words $(DESTDIR)/usr/libexec/a13-words
	install -D -m 755 $(B)/arm64/a13-words-cli $(DESTDIR)/usr/libexec/a13-words-cli
	install -D -m 644 $(DATA) $(DESTDIR)/usr/share/a13-words/words.a13w
	install -D -m 644 dist/systemd/a13-words.service $(DESTDIR)/usr/lib/systemd/user/a13-words.service
	install -D -m 644 dist/systemd/org.a13.Words.service $(DESTDIR)/usr/share/dbus-1/services/org.a13.Words.service
	install -D -m 644 README.md $(DESTDIR)/usr/share/doc/a13-words/README.md
	install -D -m 644 LICENSES.md $(DESTDIR)/usr/share/doc/a13-words/LICENSES.md
.PHONY: install-arm
