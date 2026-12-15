# a13-face-engine (own code): host and aarch64 builds against Ubuntu's
# OpenCV 4.10 (libopencv-core410, -imgproc410, -objdetect410, -video410,
# -calib3d410; objdetect brings dnn, features2d and flann along).
# Headers: libopencv-{core,imgproc,objdetect,video,calib3d}-dev unpacked, and
# features2d and flann -dev too (calib3d.hpp includes their headers). The
# libraries are linked by their sonames, so no -dev symlinks are needed.
#   make INC=<dir holding opencv4/> LIB=<dir with libopencv_*.so.410>     host
#   make arm INC=... LIB=... [RPATH_LINK=<lib dirs>]                      aarch64
# image/build-rootfs.sh builds `arm` into out/a13-face/build with the
# headers of the image's own OpenCV (apt-get download in the chroot) and the
# image's libraries.
B ?= build
INC ?= /usr/include
LIB ?= /usr/lib/x86_64-linux-gnu
RPATH_LINK ?= $(LIB)
CXXFLAGS ?= -O2 -g0
CXXFLAGS += -std=gnu++17 -Wall -Wextra -fPIE -I$(INC)/opencv4
# no build path in the engine: OpenCV's CV_Assert keeps __FILE__ of its
# headers, which sit wherever INC was unpacked (the last map that matches wins)
CXXFLAGS += -ffile-prefix-map=$(CURDIR)=. -ffile-prefix-map=$(abspath $(INC))=/usr/include
LDFLAGS += -pie -Wl,-z,relro,-z,now -L$(LIB) -Wl,-rpath-link,$(RPATH_LINK)
LIBS = -l:libopencv_objdetect.so.410 -l:libopencv_video.so.410 -l:libopencv_calib3d.so.410 \
  -l:libopencv_imgproc.so.410 -l:libopencv_core.so.410

all: $(B)/host/a13-face-engine
arm: $(B)/arm64/a13-face-engine

$(B)/host/a13-face-engine: engine.cpp
	@mkdir -p $(@D)
	$(CXX) $(CXXFLAGS) -o $@ engine.cpp $(LDFLAGS) $(LIBS)

$(B)/arm64/a13-face-engine: engine.cpp
	@mkdir -p $(@D)
	aarch64-linux-gnu-g++ $(CXXFLAGS) -mcpu=cortex-a55 -o $@ engine.cpp $(LDFLAGS) \
	  -Wl,--allow-shlib-undefined $(LIBS)
	aarch64-linux-gnu-strip $@

clean:
	rm -rf $(B)
.PHONY: all arm clean
