# Publishing

How this project goes public, and how every later version follows. Three
things are published, each by hand, each only after the test on the
maintainer's phone (docs/maintenance.md):

| What | Where | Made by |
|---|---|---|
| the source | the GitHub repository `sm-a137f-ubuntu` | `tools/export-public.sh` (`tools/make-public-tree.sh` checks the tree) → `out/public/sm-a137f-ubuntu` |
| the release files (system image, our boot parts) | GitHub Releases of that repository | `tools/make-release.sh` → `out/release/vTAG` |
| our packages | the apt repository `sm-a137f-ubuntu-apt` on GitHub Pages, `https://chelovechishee.github.io/sm-a137f-ubuntu-apt` | `tools/publish-apt.sh` (`tools/a13-repo/a13-repo`) → `out/apt-pages/sm-a137f-ubuntu-apt` |

The two names are set in one place, `tools/public-names.sh` (the account,
the code repository, the apt repository; the author of the public commits);
the scripts read them there. The texts and the built files hold them
written out (README, `install.sh`'s `REPO=` and `APT_URL=`, the apt source
of the image and of `a13-archive-keyring`, the packages' `Homepage`):
`tools/public-names.sh check` finds a place that names another
repository (the export and `publish-apt.sh` run it), and
`tools/public-names.sh rename NEW` renames the code repository to NEW and
the apt one to NEW-apt everywhere at once; then everything is built again.
None of the scripts pushes, uploads or calls GitHub: each ends with the
command to run by hand.

## Two repositories, two histories

- **The development repository** (this one, on the maintainer's PC) keeps
  its full history as it is: every branch, commit and reflog. It is never
  rewritten, squashed, filtered or pruned for publishing, and it is never
  pushed to the public repository.
- **The public repository** is a separate repository. Its first commit is
  an export of the release tree; its history begins there. Each later
  version adds one commit, again an export, and a tag.

`tools/make-public-tree.sh` only reads the development repository (`git
rev-parse`, `git archive`, `git ls-tree`): it writes a plain directory
without `.git`. The `git init` happens in that directory or in a separate
clone, never here.

## What goes in, what stays out

In: every tracked file of the release commit, the paths below excepted.

Out, enforced by `make-public-tree.sh` (`EXCLUDE`):

- `out/`, `backup/`, `firmware/`, `dl/`, `src/`, `diag/`: builds, phone
  dumps, stock firmware, downloads, kernel trees (none of it is tracked;
  the script reports any that is);
- the maintainer's notes: `SPEC.md`, `PLAN.md`, `HISTORY.md`,
  `HANDOFF.md`, `.claude/`;
- the development history itself, with what only it holds (an old host
  name and the PC's home path in a few early commits: they are in no file
  of the tree).

Out by the checks of `make-public-tree.sh` (a FAIL stops the publishing):

- binary files other than the reviewed ones of `BINARY_OK` (our
  extension, pictures, sounds), any file over 1 MB, and any file named like
  firmware, an image, an archive, a model or a build product: no vendor
  binary, no image, no model;
- private keys; SSH public keys and e-mail addresses other than the GitHub
  noreply ones are shown for review;
- home directories (`/home/NAME/`), phone numbers (shown for review: the
  tests use made-up ones);
- a named AI model: no text of ours names a speech, language or face
  model, its model hub or its quantisation (the owner's rule: the phone
  has optional AI speech recognition, an AI assistant and face unlock, and
  the person adds the models). `tools/a13-model-names.sh` holds the names and the few code
  paths that need an engine identifier (a config key, `--engine`);
  `make-public-tree.sh` FAILs on any other, and `tools/a13-leak-check`
  refuses one in our packages, the image and the release notes;
- the maintainer's private patterns (names, host names, places): a file of
  regular expressions outside the repository,
  `~/.config/a13/private-patterns` (or `PRIVATE=`), reported by file and
  line, never by text.

Out of every release (`tools/make-release.sh`):

- any boot or recovery image: they would hold Samsung's device tree (and
  for recovery the DTBO). A release carries our kernel (in the wrapper),
  our initramfs and our files; `install.sh` builds `boot.img` on the
  person's PC from them and the device tree of the person's own stock
  firmware, as the touchscreen's firmware is taken from it, and as the
  modem's and the co-processors' firmware is used in place on the phone;
- `vbmeta.img`: `install.sh` makes it from the person's stock one;
- images of the dev profile (`A13_PROFILE=owner`: Google Chrome, an SSH
  key, its automatic login with no lock screen): `make-release.sh` refuses
  an image without the release's first run, or with Chrome, an SSH key or
  host keys, that automatic login (`a13-autologin`; the release's own
  `a13-login-setup` logs in to the lock screen, which asks for the PIN),
  a machine ID (systemd's or D-Bus's), the build's
  self-signed certificate of ssl-cert and its key (made on the phone at
  the first boot, Ubuntu's `ssl-cert.service`), the copy of the PC's
  `resolv.conf` that systemd-resolved keeps, the touchscreen's firmware or
  a model in it;
- the maintainer's private package `a13-owner` (`owner/`, left out of the
  export: `make-public-tree.sh` FAILs on any file of it) and the
  assistant's language model of the owner: never published. No speech
  or language model is published (owner's decisions 12-11 and 12-12):
  the person adds a language model and a speech recognition model of
  their own in Settings. No AI model of any kind is shipped (owner's
  decision 12-12): face unlock's two models are the person's too
  (Settings > Face and Unlock > Face Models); everyone is free to use the
  models they want, and adding them is made simple. `tools/a13-leak-check`
  (run by `a13-repo build`/`update` and `make-release.sh`) refuses any
  model file (`*.onnx`, `*.gguf`, `ggml*.bin`, or GGUF/ggml content) in a
  package, the image or a release file; `make-release.sh` also refuses
  `/usr/share/a13-face/models`. `pkg/a13-features/models.list` (models a
  package would download) is empty.

## The install a release serves: two stages

1. **The PC** (`install.sh`): downloads the release's small system image
   (`rootfs-TAG.img.zst`, TAG the version in its tag form, `1.0.0-rc1`: Ubuntu's minimal desktop, the base apps, our
   files; about 1 GB, shrunk to its contents, it grows to the partition at
   the first boot) and the two boot parts, checks `SHA256SUMS`, builds
   `boot.img` and `vbmeta.img` from the person's stock firmware and compares
   them with `EXPECTED`, gives the image's file system a UUID and a
   directory hash seed of its own (the release's would be on every
   phone; the boot finds the root by partition and label), writes the
   touchscreen's firmware (and Wi-Fi, if wanted) into the image, flashes
   `boot` and `vbmeta` with heimdall and
   sends the image over the USB network.
2. **The phone, online**: unattended-upgrades brings it up to date; the
   first run's last pages and Settings > Extras install the optional
   features (`a13-feature-*`) from the apt repository through PackageKit,
   and the models they need from the release assets, Wi-Fi only.

GitHub takes files up to 2 GiB on a release; `make-release.sh` stops at
1.9 GiB for the system image. GitHub Pages takes files up to 100 MB and a
site of about 1 GB: our largest package is about 36 MB (face unlock), a
version of all packages about 100 MB, and the repository keeps three
versions of each (`KEEP`); `a13-repo stage` publishes the Pages
repository as one fresh commit each time, so its history does not grow.

## The first publication

1. **The apt key** (once): make the signing key, then
   `tools/a13-repo/a13-repo set-key FINGERPRINT` and commit. Until then
   `a13-archive-keyring` is not built, and without it no release image
   (`image/build-rootfs.sh` installs it with `a13-support` and
   `a13-kernel`). The release image's source is on
   (`image/overlay-release/etc/apt/sources.list.d/a13.sources`); the dev
   image's (`A13_PROFILE=owner`) is off, and no phone in use runs that
   image: the maintainer's own runs the release too.
2. **Build and test** on the maintainer's phone: the kernel and boot image,
   the packages (`tools/a13-repo/a13-repo build`), then
   `A13_PROFILE=release image/build-rootfs.sh`; install the
   release image with `install.sh` (a test install), go through the
   checklist of docs/maintenance.md.
3. **The release commit** here, on the release branch: README.md,
   CHANGELOG.md (`## 1.0.0 — title`), `install.sh`'s `RELEASE=1.0.0`; the
   tag and the release files write `-` for a candidate's `~`
   (`v1.0.0-rc1`: [maintenance.md](maintenance.md), "Version numbers").
4. **The release files:** `tools/make-release.sh` → `out/release/v1.0.0/`.
   The GitHub release `v1.0.0` (created from the tag in step 5; a
   pre-release while it is a candidate) gets `NOTES.md` as its text and
   these files attached, the names `install.sh` downloads:

   | Asset | What |
   |---|---|
   | `rootfs-1.0.0.img.zst` | the system image (about 650 MB; GitHub's limit is 2 GiB a file) |
   | `rootfs-1.0.0.manifest` | every package of the image and its version, and the snapshot of Ubuntu's archive it was built from |
   | `boot-kernel.gz`, `boot-ramdisk.cpio.gz` | our wrapper with the kernel and device tree; our initramfs |
   | `EXPECTED` | the SHA-256 of the `boot.img` and `vbmeta.img` that `install.sh` makes from the tested stock firmware |
   | `SHA256SUMS` | `sha256sum` lines of the five files above, in that directory; `install.sh` checks every download against it |

   `install.sh` downloads them from
   `https://github.com/chelovechishee/sm-a137f-ubuntu/releases/download/v1.0.0/`
   (`REPO=` and `RELEASE=`; `A13_RELEASE_URL` for a mirror) and refuses a
   `SHA256SUMS` that names another version's image. No boot or recovery
   image, no vbmeta, no firmware and no model is ever an asset.
5. **The public repository:**

   ```bash
   tools/export-public.sh <release-commit>    # -> out/public/sm-a137f-ubuntu
   ```

   It exports the tree (`make-public-tree.sh`: 0 FAIL, or it stops; read
   every line of `out/public/sm-a137f-ubuntu.review`), checks the public
   names, and makes a new git repository with one commit, "Ubuntu 26.04 on
   the Samsung Galaxy A13 (SM-A137F), version 1.0.0", by
   `chelovechishee <261262090+chelovechishee@users.noreply.github.com>`,
   dated in UTC (the release commit's time; `DATE=` another), and the
   annotated tag `v1.0.0`; its remote `origin` is
   `git@github.com:chelovechishee/sm-a137f-ubuntu.git`. Create the empty
   repository on GitHub (no README, no licence: the tree has them), then
   `git -C out/public/sm-a137f-ubuntu push origin main v1.0.0`.
6. **The packages:**

   ```bash
   tools/publish-apt.sh out/a13-repo/debs     # -> out/apt-pages/sm-a137f-ubuntu-apt
   ```

   `a13-repo update` and `stage` with that directory as the repository:
   the packages signed with the key of `a13-archive-keyring.asc` (gpg
   signs; the secret key never leaves the PC's gpg and the offline disk),
   checked as apt checks them, the page and `a13-archive-keyring.deb` by
   its fixed name, `.nojekyll`; then one orphan commit on `main`. It
   refuses a keyring package whose apt source or key is not the
   repository's. Create the empty repository `sm-a137f-ubuntu-apt` on
   GitHub, `git -C out/apt-pages/sm-a137f-ubuntu-apt push -f origin main`,
   then Settings > Pages: the branch `main`, the folder `/ (root)`.
   Pages keeps no history of it: each publication is one fresh commit.
7. **The whole flow on this PC first**, before any push (next section).
8. **The phones of the test switch to it** ("After the publication",
   below).
9. **A clean install from the public side:** in a fresh clone of the
   public repository, `./install.sh --stock ... --dry-run`.

## Before publishing: the whole flow on this PC

```bash
STATUS=out/rootfs/var/lib/dpkg/status \
    tools/test-public-flow.sh out/release/v1.0.0
```

It serves `out/public`, the release files and `out/apt-pages` on
127.0.0.1 laid out as GitHub serves them, then: the release's assets are
the files of `SHA256SUMS` and match it; `git clone` over http gives one
commit, by the public author, in UTC, with its tag, and names only the
public repositories; `install.sh`'s own download step (copied out of the
clone's `install.sh`) points at the GitHub release by default, downloads
and checks every file from the local copy and refuses a damaged one; apt,
with nothing but `a13-archive-keyring.deb` from the Pages repository and
its source's address changed to the local one, verifies the signature (and
refuses the repository under another key), and from the image's dpkg
state (`STATUS`, with Ubuntu's archive for its dependencies) simulates
`full-upgrade` and the install of every feature. No device is touched.

## A test install from a local mirror

A real install from the PC, before anything is published (the
maintainer's phone):

```bash
M=out/mirror                                  # an empty directory
mkdir -p $M/sm-a137f-ubuntu/releases/download
cp -al out/release/v1.0.0 $M/sm-a137f-ubuntu/releases/download/v1.0.0
cp -al out/apt-pages/sm-a137f-ubuntu-apt $M/sm-a137f-ubuntu-apt
cd $M && python3 -m http.server 8000          # while the test runs; Ctrl+C ends it
```

`python3 -m http.server` serves on every address of the PC; the phone
must reach it over the home network (a firewall on the PC must let port
8000 in). Then, from a fresh export, with the PC's address on that
network (`ip -4 addr`; below the placeholder 192.0.2.10, an address of the
documentation range: put the PC's own):

```bash
A13_RELEASE_URL=http://192.0.2.10:8000/sm-a137f-ubuntu/releases/download/v1.0.0 \
A13_APT_URL=http://192.0.2.10:8000/sm-a137f-ubuntu-apt \
    ./install.sh --stock FIRMWARE
```

`A13_RELEASE_URL` can also be `file://` the release directory, as
install.sh runs on the PC. `A13_APT_URL` is the test switch: install.sh
writes it into the image's `/etc/apt/sources.list.d/a13.sources` in place
of GitHub Pages and says so at the start and at the end. Without it the
image keeps the release source. What the mirror cannot test: nothing; no
package carries or downloads a model (the speech, language and face
models are the person's own, added in Settings).

## After the publication: the phones of the test

A phone that took its packages from the PC's mirror (a test install with
`A13_APT_URL`, or a source changed by hand) goes back to the public
repository once GitHub Pages serves it. Nothing else changes on it.

1. On the PC, the Pages repository is live and signed by our key:

   ```bash
   U=https://chelovechishee.github.io/sm-a137f-ubuntu-apt
   curl -fsS $U/dists/resolute/InRelease -o /tmp/InRelease &&
       gpgv --keyring <(gpg --dearmor < image/overlay/usr/share/keyrings/a13-archive-keyring.asc) /tmp/InRelease
   curl -fsSI $U/a13-archive-keyring.deb | head -1
   ```

2. On the phone (in a terminal, or over ssh):

   ```bash
   sudo sed -i "s|^URIs: .*|URIs: https://chelovechishee.github.io/sm-a137f-ubuntu-apt|" \
       /etc/apt/sources.list.d/a13.sources
   dpkg --verify a13-archive-keyring && echo "the source is the package's again"
   sudo apt update
   apt-cache policy a13-support a13-kernel
   ```

   `dpkg --verify` prints nothing (and the echo runs) when the file is
   the one `a13-archive-keyring` installed, so a later version of the
   package replaces it without a question. `apt update` must show no
   `Err:` or signature warning, and `apt-cache policy` the new version's
   candidate from `https://chelovechishee.github.io/sm-a137f-ubuntu-apt`.
3. `sudo apt full-upgrade` (or wait for unattended-upgrades on the charger
   and Wi-Fi): the candidate's packages replace the test ones. A new
   kernel starts with the next restart.
4. The mirror on the PC is no longer needed: stop its server.

## Every later version

1. The change is made and tested here, CHANGELOG.md gets its section
   (docs/maintenance.md, "A fix, step by step").
2. `tools/export-public.sh <commit>` with `out/public/sm-a137f-ubuntu` a
   clone of the public repository (`git clone
   git@github.com:chelovechishee/sm-a137f-ubuntu.git out/public/sm-a137f-ubuntu`
   when it is not there): the tree is replaced by the export, one commit
   "X.Y.Z — title" (the CHANGELOG heading) and the tag `vX.Y.Z` go on top,
   in UTC, by the public author; then
   `git -C out/public/sm-a137f-ubuntu push origin main vX.Y.Z`.
   (A candidate X.Y.Z~rcN: the heading says X.Y.Z~rcN, the tag is
   vX.Y.Z-rcN.)

4. The release on GitHub with the CHANGELOG section as its notes; with
   files when there is a new image or kernel (`make-release.sh`).
5. The packages: `tools/publish-apt.sh` with
   `out/apt-pages/sm-a137f-ubuntu-apt` a clone of the Pages repository
   (or the one left from the last time), then its `git push -f`.

Public times are UTC: the commits and tags (`TZ=UTC` above; `stage`'s
commands set it too), the `Date:` lines of `mainline/patches` (export new
ones with `TZ=UTC git format-patch`), the kernel's build time
(`mainline/build-kernel.sh` builds with `TZ=UTC`; `make-release.sh`
refuses a kernel whose banner has another zone).

Contributions that come in through the public repository are applied
here as normal commits (with their author kept) and go out with the next
export.
