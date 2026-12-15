# pkg/resources: «Ресурсы» (Resources) for the phone

Ubuntu's resources 1.10.2-0ubuntu3.1 with our patches (own code, DEP-3
headers), built like the other app rebuilds (../a13-deb.sh):

    pkg/resources/build-resources.sh              # arm64, the phone
    ARCH=amd64 pkg/resources/build-resources.sh   # amd64, the twin

Result: out/apps/debs-<arch>/resources/resources_1.10.2-0ubuntu3.1+a13.N_<arch>.deb
(the arm64 one also into out/local-debs, kept by the resources stanza of
image/overlay/etc/apt/preferences.d/a13-local.pref). Resources is Rust: the
crates come vendored in Ubuntu's source (debian/missing-sources, Ubuntu's
use-vendored-crates.patch). The same patches are in the SM-T510 tablet
port's packaging/resources (there as +t510.N); one arm64 binary serves both.

## The patches (in this order, d/p/a13/)
- `resources-cpu-clusters.patch`: lscpu prints a block per core type; the
  CPU page took the first one only. Now «6× Cortex-A55 + 2× Cortex-A75»,
  8 physical cores, the big cores' max clock.
- `resources-cpu-soc-thermal.patch`: the CPU temperature also from a zone
  named cpu*-thermal, else soc-thermal (the phone has soc-thermal only;
  the device tree's zone keeps its name).
- `resources-gpu-render-only.patch`: a DRM card that is not on PCI and has
  no render node (mediatek-drm, the display controller) is not a GPU.
- `resources-gpu-panfrost.patch`: the Mali GPU: «Mali-G52 MP2» from
  panfrost's GET_PARAM (product ID and shader cores), vendor Arm, the clock
  as «current / max» from devfreq, the temperature from a gpu*-thermal zone
  (none on the phone: N/A), no video memory or video engine of its own (the
  used memory is the clients' sum; the encoder/decoder rows are hidden).
- `resources-processes-panfrost.patch`: each app's and process's GPU memory
  from panfrost's fdinfo (drm-resident-memory); their GPU usage from
  drm-engine-fragment / drm-engine-vertex-tiler, which panfrost prints only
  while its profiling is on (root only; a13-gpu-top turns it on while the
  top bar's stats panel is open). Otherwise the usage is N/A, also the GPU
  page's: there is no busy counter in sysfs. Resources itself gets no root
  path.
- `resources-drives-mmc.patch`: the eMMC's name from device/name (MMC cards
  have no device/model); an SD card (device/type SD) is flash storage, not
  eMMC.
- `resources-print-hardware.patch`: `resources --print-hardware` prints the
  CPU, GPU and drive pages as text and exits, no window (a check over ssh).

No new translatable strings: the Russian comes from Ubuntu's language packs
(language-pack-gnome-ru-base) as before.

## Change and rebuild
Work in a copy of the unpacked source with its Ubuntu patches applied (a git
tree), one commit per patch, and export each with `git diff A..B` under its
DEP-3 header. On a new Ubuntu version: UBUNTU_VER and SUMS in
build-resources.sh, refresh the patches.
