// A13 phone identity (chrome-fix5), every page: Android "intent:" links the
// way Chrome on Android handles them when the app is not installed. Sites
// that see the Android identity send the person to their Android apps
// (Kinopoisk's "Войти" goes to intent://passport.yandex.ru/...;package=
// ru.yandex.taxi;S.browser_fallback_url=<web sign-in>), and desktop Chrome
// cannot open those. Here:
//  - S.browser_fallback_url (http/https): go there, in the same tab;
//  - no package and scheme http/https: open that web address (on Android
//    the browser itself would take it);
//  - otherwise (an app only, no web fallback), and "market:" links: nothing
//    happens, instead of the "Open xdg-open?" dialog.
// The Navigation API's navigate event sees script and link navigations
// before Chrome hands the URL to the system.
(() => {
  if (!window.navigation) return;
  const web = u => /^https?:\/\//i.test(u) ? u : null;
  function target(url) {
    const h = url.indexOf('#Intent;');
    if (h < 0) return null;
    const p = {};
    for (const kv of url.slice(h + 8).split(';')) {
      const i = kv.indexOf('=');
      if (i > 0) p[kv.slice(0, i)] = kv.slice(i + 1);
    }
    if (p['S.browser_fallback_url']) {
      try { return web(decodeURIComponent(p['S.browser_fallback_url'])); } catch (e) { return null; }
    }
    if (!p.package && /^https?$/i.test(p.scheme || '')) {
      return web(p.scheme + '://' + url.slice(url.indexOf('//') + 2, h));
    }
    return null;
  }
  navigation.addEventListener('navigate', e => {
    const url = e.destination.url;
    if (/^intent:/i.test(url)) {
      if (!e.cancelable) return;
      e.preventDefault();
      const t = target(url);
      if (t) location.assign(t);
    } else if (/^market:/i.test(url) && e.cancelable) {
      e.preventDefault();
    }
  });
})();
