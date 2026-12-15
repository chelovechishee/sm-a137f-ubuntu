// A13 phone identity (chrome-fix5), page world, before the page's scripts.
// The Chrome wrapper sends an Android user agent; Chrome itself still
// reports Linux desktop in navigator.userAgentData. Here the page sees what
// the UA says, the same values hints.json puts into the Sec-CH-UA-* request
// headers: an Android phone (mobile, platform "Android", version 14, form
// factor "Mobile"). Brands and versions stay Chrome's own. The getters stay
// Chrome's functions behind a Proxy, so they still print as native code.
(() => {
  const D = self.NavigatorUAData;
  if (!D || !/Android/.test(navigator.userAgent)) return;
  const P = D.prototype;
  const fix = {mobile: true, platform: 'Android', platformVersion: '14.0.0',
    formFactors: ['Mobile']};
  for (const k of ['mobile', 'platform']) {
    const o = Object.getOwnPropertyDescriptor(P, k);
    if (o && o.get) Object.defineProperty(P, k, {...o, get: new Proxy(o.get, {apply: () => fix[k]})});
  }
  const patch = r => {
    for (const k of Object.keys(fix)) if (k in r) r[k] = Array.isArray(fix[k]) ? [...fix[k]] : fix[k];
    return r;
  };
  if (P.getHighEntropyValues) {
    P.getHighEntropyValues = new Proxy(P.getHighEntropyValues, {
      apply: (f, self, args) => Reflect.apply(f, self, args).then(patch)
    });
  }
  if (P.toJSON) {
    P.toJSON = new Proxy(P.toJSON, {apply: (f, self, args) => patch(Reflect.apply(f, self, args))});
  }
})();
