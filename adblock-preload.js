const { ipcRenderer, webFrame } = require('electron');

try {
  const url = window.location.href || '';
  if (/^https?:/i.test(url)) {
    const data = ipcRenderer.sendSync('get-adblock-cosmetics-sync', url);
    if (data && data.styles) {
      webFrame.insertCSS(data.styles);
    }

    const antiAdblockShim = `
      (() => {
        if (window.__arcAntiAdblockInit) return;
        window.__arcAntiAdblockInit = true;

        try {
          Object.defineProperty(window, 'canRunAds', { value: true, writable: false, configurable: true });
          Object.defineProperty(window, 'isAdBlockActive', { value: false, writable: false, configurable: true });
          Object.defineProperty(window, 'adblock', { value: false, writable: false, configurable: true });
        } catch {}
        window.canRunAds = true;
        window.isAdBlockActive = false;

        if (!window.adsbygoogle) {
          const arr = [];
          arr.loaded = true;
          arr.push = function() { return 0; };
          window.adsbygoogle = arr;
        }
        if (!window.googletag) {
          const noop = () => {};
          const slot = { addService: () => slot, setTargeting: () => slot, defineSizeMapping: () => slot };
          const pubads = {
            setTargeting: noop, enableSingleRequest: noop, collapseEmptyDivs: noop,
            addEventListener: noop, refresh: noop, set: noop, get: () => null
          };
          window.googletag = {
            cmd: { push: (fn) => { try { if (typeof fn === 'function') fn(); } catch {} } },
            apiReady: true,
            pubads: () => pubads,
            companionAds: () => ({ setRefreshUnfilledSlots: noop }),
            sizeMapping: () => ({ addSize: () => ({ build: () => [] }), build: () => [] }),
            defineSlot: () => slot,
            defineOutOfPageSlot: () => slot,
            enableServices: noop,
            display: noop
          };
        }

        const stubFab = function() {
          this.onDetected = () => this;
          this.onNotDetected = (cb) => { if (typeof cb === 'function') setTimeout(cb, 10); return this; };
          this.on = (detected, cb) => { if (!detected && typeof cb === 'function') setTimeout(cb, 10); return this; };
          this.check = () => false;
          this.setOption = () => this;
          this.emitEvent = () => this;
        };
        try {
          const fabInstance = new stubFab();
          Object.defineProperty(window, 'fuckAdBlock', { get: () => fabInstance, set: () => {}, configurable: true });
          Object.defineProperty(window, 'blockAdBlock', { get: () => fabInstance, set: () => {}, configurable: true });
          Object.defineProperty(window, 'FuckAdBlock', { value: stubFab, configurable: true });
          Object.defineProperty(window, 'BlockAdBlock', { value: stubFab, configurable: true });
        } catch {}

        try {
          const origFetch = window.fetch;
          const BAIT_URL_RE = /(adsbygoogle|pagead|googlesyndication|doubleclick|adservice|blockadblock|fuckadblock|ad_status|adframe|prebid|adsbox|show_ads)/i;
          window.fetch = function(input) {
            const reqUrl = typeof input === 'string' ? input : (input && input.url ? input.url : '');
            if (BAIT_URL_RE.test(reqUrl)) {
              return Promise.resolve(new Response('window.canRunAds=true;', {
                status: 200,
                statusText: 'OK',
                headers: { 'Content-Type': 'application/javascript' }
              }));
            }
            return origFetch.apply(this, arguments).catch((err) => {
              if (BAIT_URL_RE.test(reqUrl)) {
                return new Response('', { status: 200 });
              }
              throw err;
            });
          };
        } catch {}
      })();
    `;
    webFrame.executeJavaScript(antiAdblockShim).catch(() => {});

    if (data && Array.isArray(data.scripts)) {
      for (const s of data.scripts) {
        webFrame.executeJavaScript(s).catch(() => {});
      }
    }
  }
} catch {}
