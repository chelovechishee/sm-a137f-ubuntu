# pkg/gnome-control-center: «Параметры» with the phone's own pages

Ubuntu's gnome-control-center 1:50.3-0ubuntu0.3 with one patch of ours (DEP-3 header), built
like the other app rebuilds (../a13-deb.sh):

    pkg/gnome-control-center/build-gnome-control-center.sh              # arm64, the phone
    ARCH=amd64 pkg/gnome-control-center/build-gnome-control-center.sh   # amd64, the twin

Result: out/apps/debs-<arch>/gnome-control-center/gnome-control-center_50.3-0ubuntu0.3+a13.N_<arch>.deb
and gnome-control-center-data_..._all.deb (BUILD=-b: the package depends on its data at
>= its own version, so both are ours; the arm64 pair also goes into out/local-debs, kept by
the gnome-control-center stanza of image/overlay/etc/apt/preferences.d/a13-local.pref).
Build time: amd64 4.5 min; arm64 under qemu-user, see build-time.txt.

## The patch (d/p/a13/)
- `cc-a13-panels.patch`: panels of ours, in C like Settings' own (panels/a13-face,
  panels/a13-battery; AdwNavigationPage + AdwPreferencesPage, made for the phone's 540 px
  and 140 % text):
  - «Лицо и разблокировка» (`a13-face`, after «Конфиденциальность и безопасность»): the faces
    of face unlock, from the system service org.a13.Face (a13-faced, image/overlay/usr/lib/a13-face):
    List, Remove (after a question; the service asks for the PIN), Enroll on a subpage «Новое
    лицо» with the camera's live picture (the service writes small RGB pictures, "A13P", into a
    pipe the panel gives it; never stored) in a circle, the progress round it on a spring, the
    service's steps (EnrollStatus) and a check mark drawn in at the end. Back (the arrow, the edge
    swipe) on that subpage cancels the enrolment; so does leaving the panel.
    Below the faces, «Экран»: «Включать при подъёме» (lift to wake, a13-lift and the Shell's
    lift.js) and «Не гасить, пока смотрю» (the smart screen timeout, smartStay.js and
    a13-faced's Presence), AdwSwitchRows bound to org.a13.phone lift-to-wake and
    stay-while-looking (the a13-phone@a13 extension's schema; the group shows only when the
    schema is installed).
  - «Батарея» (`a13-battery`, after «Питание»): what used the battery, «Сегодня» or «С зарядки»,
    the bars on a soft spring. The numbers: `a13-battery-report --panel` (batterylib.py, JSON with
    both periods and all the texts), run in the background when the page is shown, again after a
    fresh sample (a13-battery-sample@open.service of the user's systemd) and every minute while
    the page is seen. The counting stays in batterylib.py (one place, its tests).

  - «Ассистент» (`a13-assistant`, after the face panel; desktop file and icon from this package):
    where the assistant thinks (on the phone / an online service with an OpenAI-compatible
    chat API), «Модель на телефоне» (the GGUF files of /usr/share/a13-assistant/models and
    ~/.local/share/a13-assistant/models; fits / tight / too big from MemTotal − 1.5 GB; add
    from a file, download by an https link over Wi-Fi with an optional SHA-256; remove the
    person's own), «Онлайн-сервис» (address, key in the GNOME keyring under the libsecret
    schema org.a13.Assistant with attribute url, model name, Fetch list, Test with plain
    words; a privacy notice once per host), «Справка о телефоне» (the facts file in an
    editor with a live token estimate against 650; Save writes ~/.config/a13-assistant/
    facts-<lang>.md and rebuilds the cached prefix once for the fine-tuned format; Restore
    default), the fallback and the request-log switches. All through the assistant's own
    helper, /usr/lib/a13-assistant/a13-assistant-settings (JSON on its last line).
    Without the assistant: its row in «Дополнения» in place.
  - «Дополнения» (`a13-extras`, after «Приложения»): one row per a13-feature-* package of our
    apt repo (its X-A13-* fields read from apt's lists: download, disk, memory, the terms
    note to accept, a source package to install first), Install / Remove with the progress in
    the row through PackageKit's D-Bus API (GDBus, no packagekit-glib: no new build-dep),
    only over Wi-Fi (NetworkManager: Wi-Fi or a cable, not metered) and with the space plus
    1 GB free; the language pack waiting for the network, from /run/a13-lang-pack/pending.
    Below, the models the installed extras download (/usr/share/a13-models/ID.model from the
    package that uses one, panels/a13-common/a13-models.c): libsoup into ~/.cache, size and
    SHA-256 checked, then `pkexec install` to the manifest's Install-As; Remove: `pkexec rm`.
  - «Оформление → Экран блокировки» (panels/background/cc-a13-lock-page.c; the Appearance
    page is now a navigation page): none / a still picture (ours, or «Your photo…») / a moving
    loop (/usr/share/a13-wallpaper/NAME.a13f, or «Your video…») and the tone; the person's
    photo and video go through `a13-wallpaper-import [--still] FILE` (JSON lines: progress,
    done, error codes; SIGTERM cancels); GSettings org.a13.phone.lock-screen (background,
    moving, still, tone; names in panels/a13-common/a13-common.h). The group shows only when
    that schema is installed.
  - «Конфиденциальность»: «Найти телефон» (a13-find-phone show --json / word --stdin / add /
    remove / test 10) and «Для разработчиков» (pkexec /usr/sbin/a13-dev-access on|off,
    status without pkexec).
  - panels/a13-common: what the pages share (the features, PackageKit, Wi-Fi, a helper's
    output line by line, the feature row) and our own gettext domain `a13-settings`
    (English msgids, po/ru.po keeping the Russian wording of +a13.3); Ubuntu's language
    packs carry gnome-control-center-2.0 only, so they never hide ours.

  A panel shows only when what it talks to is installed, or (assistant, face, extras) when
  our apt repo offers it (shell/cc-panel-loader.c: the file, or a "Package: a13-feature-…"
  stanza in apt's lists under 4 MB).
  The face and battery rows' name, icon and search words come from `gnome-<id>-panel.desktop` in
  the image (image/overlay/usr/share/applications; icons org.a13.Face-symbolic and
  org.a13.Battery-symbolic in hicolor/symbolic/apps). Also `gnome-control-center <id>`,
  Settings' own search and the Shell's search (gnome-control-center-search-provider, the same
  loader).

## Change and rebuild
Work in a copy of the unpacked source with Ubuntu's patches applied (a git tree), commit,
export `git diff` under the DEP-3 header. On a new Ubuntu version: UBUNTU_VER and SUMS in
build-gnome-control-center.sh, refresh the patch (it touches shell/cc-panel-loader.c,
shell/cc-panel-list.c, panels/meson.build, panels/background, panels/privacy and adds
panels/a13-common, panels/a13-face, panels/a13-battery, panels/a13-assistant, panels/a13-extras).
The Russian: `xgettext --keyword=A13_ --keyword=A13_N -f panels/a13-common/po/POTFILES`, then
msgmerge into po/ru.po.
