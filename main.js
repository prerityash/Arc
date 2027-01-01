const { app, BrowserWindow, ipcMain, clipboard, Menu, session, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const net = require('net');
const { FiltersEngine, Request } = require('@ghostery/adblocker');
const { parse: parseDomain } = require('tldts-experimental');

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
  app.commandLine.appendSwitch('log-level', '3');
}

const DEFAULT_SHORTCUTS = {
  toggleSidebar: 'Ctrl+B',
  newWorkspace: 'Ctrl+N',
  searchScreen: 'Ctrl+L',
  openSettings: 'Ctrl+S',
  toggleStickyNote: 'Ctrl+M',
  toggleAllNotes: 'Ctrl+Shift+M',
  toggleFullscreen: 'Ctrl+Shift+F',
  nextTab: 'Shift+ArrowDown',
  prevTab: 'Shift+ArrowUp',
  nextSubTab: 'Shift+ArrowRight',
  prevSubTab: 'Shift+ArrowLeft',
  nextGroup: 'Alt+ArrowDown',
  prevGroup: 'Alt+ArrowUp',
  lockApp: 'Ctrl+Shift+L'
};

let activeShortcuts = { ...DEFAULT_SHORTCUTS };
let shortcutsPaused = false;

function toElectronAccelerator(combo) {
  if (!combo) return '';
  return combo
    .split('+')
    .map(part => {
      if (part === 'Ctrl') return 'Control';
      if (part === 'ArrowDown') return 'Down';
      if (part === 'ArrowUp') return 'Up';
      if (part === 'ArrowLeft') return 'Left';
      if (part === 'ArrowRight') return 'Right';
      if (part === ' ') return 'Space';
      return part;
    })
    .join('+');
}

let lastShortcutTime = 0;
let lastShortcutAction = '';

function triggerShortcut(win, action) {
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  if (action === lastShortcutAction && now - lastShortcutTime < 100) return;
  lastShortcutAction = action;
  lastShortcutTime = now;
  win.webContents.send('shortcut-triggered', action);
}

function registerAppShortcuts(win) {
  globalShortcut.unregisterAll();
  if (shortcutsPaused || !win || win.isDestroyed()) {
    Menu.setApplicationMenu(null);
    return;
  }

  const submenu = [];
  for (const [action, combo] of Object.entries(activeShortcuts)) {
    const accel = toElectronAccelerator(combo);
    if (!accel) continue;
    submenu.push({
      label: action,
      accelerator: accel,
      click: () => triggerShortcut(win, action)
    });
  }

  const menu = Menu.buildFromTemplate([{ label: 'Arc', submenu }]);
  Menu.setApplicationMenu(menu);
  win.setMenuBarVisibility(false);
}

function runWindowsHelloScript(scriptBody) {
  return new Promise((resolve) => {
    const b64 = Buffer.from(scriptBody, 'utf16le').toString('base64');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', b64],
      { timeout: 60000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err && !stdout) {
          resolve({ ok: false, error: (stderr || err.message || 'Windows Hello failed').trim() });
          return;
        }
        const lines = (stdout || '').trim().split(/\r?\n/);
        const last = lines[lines.length - 1] || '';
        try {
          resolve(JSON.parse(last));
        } catch {
          resolve({ ok: false, error: last || (stderr || 'Unexpected Windows Hello output').trim() });
        }
      }
    );
  });
}

async function checkWindowsHelloAvailability() {
  const script = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}
[Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime] | Out-Null
$avail = Await ([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])
@{ ok = ($avail.ToString() -eq 'Available'); availability = $avail.ToString() } | ConvertTo-Json -Compress
`;
  return runWindowsHelloScript(script);
}

async function verifyWindowsHello(win, message = 'Unlock Arc Workspace') {
  let hwndStr = '0';
  if (win && !win.isDestroyed()) {
    try {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      const buf = win.getNativeWindowHandle();
      hwndStr = (buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0))).toString();
    } catch {}
  }

  const safeMsg = JSON.stringify(String(message || 'Unlock Arc Workspace'));
  const script = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}
[Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime] | Out-Null
[Windows.Security.Credentials.UI.UserConsentVerificationResult,Windows.Security.Credentials.UI,ContentType=WindowsRuntime] | Out-Null
$avail = (Await ([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])).ToString()
if ($avail -ne 'Available') {
  @{ ok = $false; availability = $avail; result = $avail } | ConvertTo-Json -Compress
  exit 0
}
$cs = @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;

[ComImport]
[Guid("39E050C3-4E74-441A-8DC0-B81104DF949C")]
[InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
public interface IUserConsentVerifierInterop {
    [PreserveSig]
    int RequestVerificationForWindowAsync(
        IntPtr appWindow,
        [MarshalAs(UnmanagedType.HString)] string message,
        ref Guid riid,
        [MarshalAs(UnmanagedType.IInspectable)] out object asyncOperation);
}

public static class ArcHelloAuth {
    public static object BeginVerify(Type verifierType, IntPtr hwnd, string message, Guid riid) {
        var factory = (IUserConsentVerifierInterop)WindowsRuntimeMarshal.GetActivationFactory(verifierType);
        object asyncOp = null;
        int hr = factory.RequestVerificationForWindowAsync(hwnd, message, ref riid, out asyncOp);
        Marshal.ThrowExceptionForHR(hr);
        return asyncOp;
    }
}
'@
$refs = @([System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeMarshal].Assembly.Location)
Add-Type -TypeDefinition $cs -ReferencedAssemblies $refs -ErrorAction Stop
$msg = ${safeMsg}
$hwndInt = [Int64]${hwndStr}
$verifierType = [Windows.Security.Credentials.UI.UserConsentVerifier]
$asyncOpGuid = ($verifierType.GetMethod('RequestVerificationAsync').ReturnType).GUID
if ($hwndInt -ne 0) {
  $op = [ArcHelloAuth]::BeginVerify($verifierType, [IntPtr]::new($hwndInt), $msg, $asyncOpGuid)
} else {
  $op = $verifierType::RequestVerificationAsync($msg)
}
$res = (Await $op ([Windows.Security.Credentials.UI.UserConsentVerificationResult])).ToString()
@{ ok = ($res -eq 'Verified'); availability = $avail; result = $res } | ConvertTo-Json -Compress
`;
  return runWindowsHelloScript(script);
}

function getConfigPath() {
  return path.join(app.getPath('userData'), 'arc-config.json');
}

function getChromeUserDataDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Google', 'Chrome', 'User Data');
  } else if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
  }
  return path.join(os.homedir(), '.config', 'google-chrome');
}

function scanChromeProfiles() {
  const userDataDir = getChromeUserDataDir();
  const profiles = [];

  if (!fs.existsSync(userDataDir)) {
    return profiles;
  }

  // Try reading Local State first for fast profile metadata
  const localStatePath = path.join(userDataDir, 'Local State');
  if (fs.existsSync(localStatePath)) {
    try {
      const localState = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
      const infoCache = localState?.profile?.info_cache;
      if (infoCache && typeof infoCache === 'object') {
        for (const [dirName, info] of Object.entries(infoCache)) {
          profiles.push({
            id: dirName,
            name: info.name || dirName,
            email: info.user_name || '',
            gaiaName: info.gaia_name || ''
          });
        }
        return profiles;
      }
    } catch (err) {
      console.error('Failed to parse Chrome Local State:', err.message);
    }
  }

  // Fallback: scan directories
  try {
    const entries = fs.readdirSync(userDataDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && (entry.name === 'Default' || entry.name.startsWith('Profile '))) {
        const prefPath = path.join(userDataDir, entry.name, 'Preferences');
        let name = entry.name;
        let email = '';
        if (fs.existsSync(prefPath)) {
          try {
            const prefs = JSON.parse(fs.readFileSync(prefPath, 'utf8'));
            name = prefs?.profile?.name || entry.name;
            email = prefs?.account_info?.[0]?.email || '';
          } catch {}
        }
        profiles.push({ id: entry.name, name, email, gaiaName: '' });
      }
    }
  } catch (err) {
    console.error('Failed to scan Chrome profiles:', err.message);
  }

  return profiles;
}

function resolveExtensionName(extDir, rawName) {
  if (!rawName || !rawName.startsWith('__MSG_')) return rawName || path.basename(path.dirname(extDir));
  const msgKey = rawName.slice(6, -2);
  for (const locale of ['en', 'en_US', 'en_GB']) {
    const msgPath = path.join(extDir, '_locales', locale, 'messages.json');
    if (fs.existsSync(msgPath)) {
      try {
        const msgs = JSON.parse(fs.readFileSync(msgPath, 'utf8'));
        const entry = msgs[msgKey] || msgs[msgKey.toLowerCase()];
        if (entry?.message) return entry.message;
      } catch {}
    }
  }
  return path.basename(path.dirname(extDir));
}

const adBlockPartitions = new Map();
const adBlockSessions = new Set();
let adBlockerEngine = null;
let adBlockerInitPromise = null;

function mapElectronResourceType(rt) {
  switch (rt) {
    case 'mainFrame': return 'main_frame';
    case 'subFrame': return 'sub_frame';
    case 'stylesheet': return 'stylesheet';
    case 'script': return 'script';
    case 'image': return 'image';
    case 'font': return 'font';
    case 'object': return 'object';
    case 'xhr': return 'xmlhttprequest';
    case 'ping': return 'ping';
    case 'cspReport': return 'csp_report';
    case 'media': return 'media';
    case 'webSocket': return 'websocket';
    default: return 'other';
  }
}

function getAdBlockerCachePath() {
  return path.join(app.getPath('userData'), 'adblocker-engine-full.bin');
}

function initAdBlockerEngine() {
  if (adBlockerEngine) return Promise.resolve(adBlockerEngine);
  if (adBlockerInitPromise) return adBlockerInitPromise;

  const cachePath = getAdBlockerCachePath();
  let cacheAgeMs = Infinity;
  if (fs.existsSync(cachePath)) {
    try {
      const stat = fs.statSync(cachePath);
      cacheAgeMs = Date.now() - stat.mtimeMs;
      adBlockerEngine = FiltersEngine.deserialize(fs.readFileSync(cachePath));
    } catch {
      adBlockerEngine = null;
    }
  }

  // If fresh cache loaded (< 3 days), keep using it synchronously
  if (adBlockerEngine && cacheAgeMs < 3 * 24 * 60 * 60 * 1000) {
    return Promise.resolve(adBlockerEngine);
  }

  adBlockerInitPromise = (async () => {
    try {
      const engine = await FiltersEngine.fromPrebuiltFull(fetch);
      adBlockerEngine = engine;
      try {
        fs.writeFileSync(cachePath, engine.serialize());
      } catch {}
    } catch (err) {
      console.error('Failed to update adblocker engine:', err.message);
    } finally {
      adBlockerInitPromise = null;
    }
    return adBlockerEngine;
  })();

  return adBlockerInitPromise;
}

const AD_BLOCK_PATTERNS = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'adservice.google.',
  'googletagmanager.com',
  'google-analytics.com',
  'ads.youtube.com',
  'youtube.com/pagead/',
  'youtube.com/api/stats/ads',
  'youtube.com/ptracking',
  'youtube.com/youtubei/v1/player/ad_break',
  'amazon-adsystem.com',
  'pubmatic.com',
  'rubiconproject.com',
  'openx.net',
  'criteo.com',
  'criteo.net',
  'casalemedia.com',
  'adnxs.com',
  'adsrvr.org',
  'adform.net',
  'adsafeprotected.com',
  'moatads.com',
  'scorecardresearch.com',
  'quantserve.com',
  'mediavine.com',
  'adthrive.com',
  'raptive.com',
  'taboola.com',
  'outbrain.com',
  'mgid.com',
  'revcontent.com',
  'popads.net',
  'popcash.net',
  'propellerads.com',
  'monetag.com',
  'hilltopads.com',
  'adsterra.com',
  'ad-maven.com',
  'admaven.com',
  'richpush.co',
  'richads.com',
  'evadav.com',
  'galaksion.com',
  'clickadu.com',
  'clickaine.com',
  'onclkds.com',
  'oclasrv.com',
  'tsyndicate.com',
  'realsrv.com',
  'trafficstars.com',
  'popmyads.com',
  'a-ads.com',
  'coinzilla.com',
  'bitmedia.io',
  'cointraffic.io',
  'setupad.com',
  'ezoic.net',
  'vdo.ai',
  'primis.tech',
  'connatix.com',
  'teads.tv',
  'exoclick.com',
  'trafficjunky.net',
  'juicyads.com',
  'zedo.com',
  'bidswitch.net',
  'sharethrough.com',
  '33across.com',
  'spotxchange.com',
  'applovin.com',
  'inmobi.com',
  'ads.yahoo.com',
  'advertising.com',
  'adroll.com',
  'hotjar.com',
  'clarity.ms',
  'yandex.ru/ads',
  'an.yandex.ru',
  'mc.yandex.ru',
  '/pagead/',
  '/adserver/',
  '/inpagepush',
  '/popunder'
];

const TRANSPARENT_GIF_URL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const NOOP_JS_URL = 'data:application/javascript;base64,' + Buffer.from('(function(){window.canRunAds=true;})();').toString('base64');
const ADSBYGOOGLE_JS_URL = 'data:application/javascript;base64,' + Buffer.from('window.adsbygoogle=window.adsbygoogle||[];window.adsbygoogle.loaded=true;window.adsbygoogle.push=window.adsbygoogle.push||function(){};').toString('base64');

function matchAdRequest(url, sourceUrl = '', resourceType = 'other') {
  const lower = (url || '').toLowerCase();
  const mappedType = mapElectronResourceType(resourceType);
  let blocked = false;
  let redirectURL = '';

  if (adBlockerEngine) {
    try {
      const req = Request.fromRawDetails({
        url,
        sourceUrl: sourceUrl || '',
        type: mappedType
      });
      const res = adBlockerEngine.match(req);
      if (res.redirect && res.redirect.dataUrl) {
        blocked = true;
        redirectURL = res.redirect.dataUrl;
      } else if (res.match) {
        blocked = true;
      }
    } catch {}
  }
  if (!blocked && AD_BLOCK_PATTERNS.some(pat => lower.includes(pat))) {
    blocked = true;
  }

  if (blocked && !redirectURL) {
    if (mappedType === 'script') {
      redirectURL = lower.includes('adsbygoogle') ? ADSBYGOOGLE_JS_URL : NOOP_JS_URL;
    } else if (mappedType === 'image') {
      redirectURL = TRANSPARENT_GIF_URL;
    }
  }

  return { blocked, redirectURL };
}

function checkPortOpen(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

let torProcess = null;

function findTorExe() {
  const candidates = [
    'D:\\PC [req]\\Tor Browser\\Browser\\TorBrowser\\Tor\\tor.exe',
    path.join(os.homedir(), 'Desktop', 'Tor Browser', 'Browser', 'TorBrowser', 'Tor', 'tor.exe'),
    path.join(os.homedir(), 'Downloads', 'Tor Browser', 'Browser', 'TorBrowser', 'Tor', 'tor.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Tor Browser', 'Browser', 'TorBrowser', 'Tor', 'tor.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Tor Browser', 'Browser', 'TorBrowser', 'Tor', 'tor.exe'),
    path.join(process.env.ProgramFiles || '', 'Tor Browser', 'Browser', 'TorBrowser', 'Tor', 'tor.exe'),
    'C:\\Tor\\tor\\tor.exe'
  ];
  return candidates.find(p => p && fs.existsSync(p)) || null;
}

let torBootstrapped = false;

async function ensureTorRunning() {
  if (await checkPortOpen('127.0.0.1', 9050)) return { ok: true, rule: 'socks5://127.0.0.1:9050' };
  if (await checkPortOpen('127.0.0.1', 9150)) return { ok: true, rule: 'socks5://127.0.0.1:9150' };

  const torExe = findTorExe();
  if (!torExe) {
    return { ok: false, error: 'Tor is not installed (tor.exe not found) and no Tor proxy is running on 9050/9150.' };
  }

  const torDir = path.dirname(torExe);
  const dataDir = path.join(app.getPath('userData'), 'tor-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const arcTorrc = path.join(dataDir, 'arc-torrc');
  const geoip = path.join(torDir, 'geoip');
  const geoip6 = path.join(torDir, 'geoip6');
  const esc = (s) => s.replace(/\\/g, '\\\\');
  const torrcLines = [
    'SocksPort 9050',
    'ControlPort 127.0.0.1:9051',
    'CookieAuthentication 0',
    'DisableNetwork 0',
    `DataDirectory "${esc(dataDir)}"`
  ];
  if (fs.existsSync(geoip)) torrcLines.push(`GeoIPFile "${esc(geoip)}"`);
  if (fs.existsSync(geoip6)) torrcLines.push(`GeoIPv6File "${esc(geoip6)}"`);
  fs.writeFileSync(arcTorrc, torrcLines.join('\n') + '\n', 'utf8');

  if (!torProcess || torProcess.killed) {
    torBootstrapped = false;
    const args = ['--defaults-torrc', arcTorrc, '-f', arcTorrc];

    torProcess = spawn(torExe, args, {
      cwd: torDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    torProcess.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Bootstrapped 100%')) {
        torBootstrapped = true;
      }
    });
    torProcess.on('exit', () => {
      torProcess = null;
      torBootstrapped = false;
    });
  }

  // Wait up to 60s for Tor to finish bootstrapping & open SOCKS port 9050
  for (let i = 0; i < 120; i++) {
    if (!torProcess) break;
    if (torBootstrapped && (await checkPortOpen('127.0.0.1', 9050, 400))) {
      return { ok: true, rule: 'socks5://127.0.0.1:9050' };
    }
    await new Promise(r => setTimeout(r, 500));
  }
  if (await checkPortOpen('127.0.0.1', 9050, 400)) {
    return { ok: true, rule: 'socks5://127.0.0.1:9050' };
  }
  return { ok: false, error: 'Tor started, but could not finish bootstrapping (network may be blocking Tor relays).' };
}

function stopBackgroundTor() {
  if (torProcess && !torProcess.killed) {
    try { torProcess.kill(); } catch {}
    torProcess = null;
  }
}

function sendTorControl(commands) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let buffer = '';
    socket.setTimeout(3000);
    socket.once('error', (err) => {
      socket.destroy();
      reject(err);
    });
    socket.once('timeout', () => {
      socket.destroy();
      reject(new Error('Tor ControlPort timeout'));
    });
    socket.connect(9051, '127.0.0.1', () => {
      socket.write(['AUTHENTICATE', ...commands, 'QUIT'].join('\r\n') + '\r\n');
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
    });
    socket.once('end', () => resolve(buffer));
  });
}

async function getActiveTorCircuit() {
  try {
    const raw = await sendTorControl(['GETINFO circuit-status']);
    const lines = raw.split(/\r?\n/);
    const builtLine = lines.find(l => /\bBUILT\b/.test(l) && /PURPOSE=GENERAL/.test(l))
      || lines.find(l => /\bBUILT\b/.test(l));
    if (!builtLine) return [];

    const pathMatch = builtLine.match(/\bBUILT\s+(\S+)/);
    if (!pathMatch) return [];
    const hops = pathMatch[1].split(',').slice(0, 3);
    const roles = ['Guard', 'Middle', 'Exit'];
    const result = [];

    for (let i = 0; i < hops.length; i++) {
      const [fpRaw, nick] = hops[i].split('~');
      const fp = fpRaw.replace(/^\$/, '');
      const nsRaw = await sendTorControl([`GETINFO ns/id/${fp}`]);
      const rMatch = nsRaw.match(/^r\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\d+\.\d+\.\d+\.\d+)/m);
      const ip = rMatch ? rMatch[1] : '';
      let country = '';
      if (ip) {
        const ccRaw = await sendTorControl([`GETINFO ip-to-country/${ip}`]);
        const ccMatch = ccRaw.match(/ip-to-country\/[^=]+=([a-zA-Z]{2})/);
        if (ccMatch) country = ccMatch[1].toUpperCase();
      }
      result.push({ role: roles[i] || `Hop ${i + 1}`, name: nick || fp.slice(0, 8), ip, country });
    }
    return result;
  } catch {
    return [];
  }
}

async function detectTorProxyRule(customRule) {
  if (customRule && customRule.trim()) {
    const rule = customRule.trim();
    const m = rule.match(/^(?:socks5|socks4|http|https):\/\/([^:/]+):(\d+)/i);
    if (m) {
      const reachable = await checkPortOpen(m[1], parseInt(m[2], 10));
      return reachable ? { ok: true, rule } : { ok: false, error: `Proxy not reachable at ${m[1]}:${m[2]}` };
    }
    return { ok: true, rule };
  }
  return ensureTorRunning();
}

function setAdBlockForPartition(partition, enabled) {
  if (!partition) return;
  const isEnabled = Boolean(enabled);
  adBlockPartitions.set(partition, isEnabled);
  const ses = session.fromPartition(partition);
  const preloadId = 'arc-adblock-preload';
  if (isEnabled) {
    adBlockSessions.add(ses);
    initAdBlockerEngine();
    try {
      const existing = typeof ses.getPreloadScripts === 'function' ? ses.getPreloadScripts() : [];
      if (!existing.some(p => p.id === preloadId) && typeof ses.registerPreloadScript === 'function') {
        ses.registerPreloadScript({
          id: preloadId,
          type: 'frame',
          filePath: path.join(__dirname, 'adblock-preload.js')
        });
      }
    } catch {}
  } else {
    adBlockSessions.delete(ses);
    try {
      if (typeof ses.unregisterPreloadScript === 'function') {
        ses.unregisterPreloadScript(preloadId);
      }
    } catch {}
  }
  if (ses.__arcAdBlockHooked) return;
  ses.__arcAdBlockHooked = true;

  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    if (!adBlockPartitions.get(partition)) {
      callback({ cancel: false });
      return;
    }
    const result = matchAdRequest(details.url, details.referrer || details.initiator || '', details.resourceType);
    if (result.redirectURL) {
      callback({ redirectURL: result.redirectURL });
    } else {
      callback({ cancel: result.blocked });
    }
  });
}

function resolveLatestExtensionPath(extPath) {
  if (fs.existsSync(extPath)) return extPath;
  const extIdDir = path.dirname(extPath);
  if (!fs.existsSync(extIdDir)) return null;
  try {
    const versions = fs.readdirSync(extIdDir).filter(v => fs.statSync(path.join(extIdDir, v)).isDirectory());
    if (versions.length === 0) return null;
    return path.join(extIdDir, versions[versions.length - 1]);
  } catch {
    return null;
  }
}

async function loadExtensionsForPartition(partition, paths) {
  if (!partition || !Array.isArray(paths)) return { loaded: [], errors: [] };
  const ses = session.fromPartition(partition);
  const extApi = ses.extensions || ses;
  const loaded = [];
  const errors = [];

  for (const rawPath of paths) {
    const extPath = resolveLatestExtensionPath(rawPath);
    if (!extPath) {
      errors.push({ path: rawPath, error: 'Extension folder not found' });
      continue;
    }
    try {
      const existing = extApi.getAllExtensions();
      let ext = existing.find(e => e.path === extPath);
      if (!ext) {
        ext = await extApi.loadExtension(extPath, { allowFileAccess: true });
      }
      loaded.push({
        id: ext.id,
        name: ext.name,
        path: extPath,
        popup: ext.manifest?.action?.default_popup || ext.manifest?.browser_action?.default_popup || ''
      });
    } catch (err) {
      console.error('Failed to load extension:', extPath, err.message);
      errors.push({ path: rawPath, error: err.message });
    }
  }
  return { loaded, errors };
}

function scanChromeExtensions(profileId) {
  const userDataDir = getChromeUserDataDir();
  const profileIds = profileId ? [profileId] : scanChromeProfiles().map(p => p.id);
  const results = [];
  const seen = new Set();

  for (const pid of profileIds) {
    const extRoot = path.join(userDataDir, pid, 'Extensions');
    if (!fs.existsSync(extRoot)) continue;
    try {
      for (const extId of fs.readdirSync(extRoot)) {
        const extIdDir = path.join(extRoot, extId);
        if (!fs.statSync(extIdDir).isDirectory()) continue;
        const versions = fs.readdirSync(extIdDir).filter(v => fs.statSync(path.join(extIdDir, v)).isDirectory());
        if (versions.length === 0) continue;
        const verDir = path.join(extIdDir, versions[versions.length - 1]);
        const manifestPath = path.join(verDir, 'manifest.json');
        if (!fs.existsSync(manifestPath)) continue;
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          const name = resolveExtensionName(verDir, manifest.name);
          const popup = manifest.action?.default_popup || manifest.browser_action?.default_popup || '';
          if (!seen.has(verDir)) {
            seen.add(verDir);
            results.push({ id: extId, profileId: pid, name, version: manifest.version || '', path: verDir, popup });
          }
        } catch {}
      }
    } catch {}
  }
  return results;
}

function loadConfig() {
  const configPath = getConfigPath();
  if (fs.existsSync(configPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (cfg?.shortcuts) {
        activeShortcuts = { ...DEFAULT_SHORTCUTS, ...cfg.shortcuts };
      }
      return cfg;
    } catch (err) {
      console.error('Failed to load config:', err.message);
    }
  }
  return null;
}

function saveConfig(config) {
  try {
    if (config?.shortcuts) {
      activeShortcuts = { ...DEFAULT_SHORTCUTS, ...config.shortcuts };
      registerAppShortcuts(BrowserWindow.getAllWindows()[0]);
    }
    fs.writeFileSync(getConfigPath(), JSON.stringify(config, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('Failed to save config:', err.message);
    return false;
  }
}

let mainWindow = null;
let manualFullscreen = false;
let htmlFullscreenActive = false;

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 640,
    fullscreenable: true,
    title: 'Arc — Unified AI Workspace',
    icon: path.join(__dirname, 'assest', 'arc icon.ico'),
    backgroundColor: '#0d0f14',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true
    }
  });

  mainWindow = win;
  win.loadFile('index.html');

  win.once('ready-to-show', () => registerAppShortcuts(win));
  win.on('focus', () => registerAppShortcuts(win));
  win.on('blur', () => {
    globalShortcut.unregisterAll();
    Menu.setApplicationMenu(null);
  });
  win.on('enter-full-screen', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('webview-fullscreen', true);
    }
  });
  win.on('leave-full-screen', () => {
    manualFullscreen = false;
    htmlFullscreenActive = false;
    if (!win.isDestroyed()) {
      win.webContents.send('webview-fullscreen', false);
    }
  });
  win.on('closed', () => { mainWindow = null; });
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  if (!gotTheLock) return;
  ipcMain.handle('get-chrome-profiles', () => scanChromeProfiles());
  ipcMain.handle('get-chrome-extensions', (_event, profileId) => scanChromeExtensions(profileId));
  ipcMain.handle('load-workspace-extensions', async (_event, { partition, paths }) => {
    return loadExtensionsForPartition(partition, paths);
  });
  ipcMain.handle('open-extension-popup', async (_event, { partition, extPath }) => {
    const res = await loadExtensionsForPartition(partition, [extPath]);
    const item = res.loaded[0];
    if (!item || !item.popup) {
      return { ok: false, error: res.errors[0]?.error || 'This extension has no popup UI.' };
    }
    const popupUrl = `chrome-extension://${item.id}/${item.popup.replace(/^\/+/, '')}`;
    const popupWin = new BrowserWindow({
      width: 420,
      height: 580,
      title: item.name,
      autoHideMenuBar: true,
      backgroundColor: '#191626',
      webPreferences: {
        partition,
        contextIsolation: true,
        nodeIntegration: false
      }
    });
    popupWin.loadURL(popupUrl);
    return { ok: true };
  });
  ipcMain.handle('unload-workspace-extension', (_event, { partition, extId }) => {
    if (!partition || !extId) return false;
    try {
      const ses = session.fromPartition(partition);
      const extApi = ses.extensions || ses;
      extApi.removeExtension(extId);
      return true;
    } catch {
      return false;
    }
  });
  ipcMain.handle('set-workspace-adblock', (_event, { partition, enabled }) => {
    setAdBlockForPartition(partition, enabled);
    return true;
  });
  ipcMain.handle('get-adblock-cosmetics', (_event, pageUrl) => {
    if (!adBlockerEngine || !pageUrl || !/^https?:/i.test(pageUrl)) {
      return { styles: '', scripts: [] };
    }
    try {
      const parsed = parseDomain(pageUrl);
      const cos = adBlockerEngine.getCosmeticsFilters({
        url: pageUrl,
        hostname: parsed.hostname || '',
        domain: parsed.domain || '',
        getInjectionRules: true,
        getExtendedRules: true
      });
      return { styles: cos.styles || '', scripts: cos.scripts || [] };
    } catch {
      return { styles: '', scripts: [] };
    }
  });
  ipcMain.on('get-adblock-cosmetics-sync', (event, pageUrl) => {
    if (!adBlockerEngine || !pageUrl || !/^https?:/i.test(pageUrl)) {
      event.returnValue = { styles: '', scripts: [] };
      return;
    }
    try {
      const parsed = parseDomain(pageUrl);
      const cos = adBlockerEngine.getCosmeticsFilters({
        url: pageUrl,
        hostname: parsed.hostname || '',
        domain: parsed.domain || '',
        getInjectionRules: true,
        getExtendedRules: true
      });
      event.returnValue = { styles: cos.styles || '', scripts: cos.scripts || [] };
    } catch {
      event.returnValue = { styles: '', scripts: [] };
    }
  });
  ipcMain.handle('set-anonymous-proxy', async (_event, { partition, enabled, proxyRule }) => {
    if (!partition) return { ok: false, error: 'Missing partition' };
    const ses = session.fromPartition(partition);
    if (!enabled) {
      await ses.setProxy({ mode: 'direct' });
      stopBackgroundTor();
      return { ok: true, enabled: false };
    }
    const detected = await detectTorProxyRule(proxyRule);
    if (!detected.ok) {
      await ses.setProxy({ mode: 'direct' });
      return detected;
    }
    await ses.setProxy({
      proxyRules: detected.rule,
      proxyBypassRules: '<local>'
    });
    return { ok: true, enabled: true, rule: detected.rule };
  });
  ipcMain.handle('new-tor-circuit', async (_event, partition) => {
    try {
      await sendTorControl(['SIGNAL NEWNYM']);
      if (partition) {
        await session.fromPartition(partition).closeAllConnections();
      }
      // Brief pause so Tor prepares a fresh circuit
      await new Promise(r => setTimeout(r, 600));
      const circuit = await getActiveTorCircuit();
      return { ok: true, circuit };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('get-tor-circuit', async () => {
    const circuit = await getActiveTorCircuit();
    return { ok: true, circuit };
  });
  ipcMain.handle('load-config', () => loadConfig());
  ipcMain.handle('save-config', (_event, config) => saveConfig(config));
  ipcMain.on('save-config-sync', (event, config) => {
    event.returnValue = saveConfig(config);
  });
  ipcMain.handle('capture-region', async (event, rect) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return false;
    const img = await win.capturePage(rect);
    clipboard.writeImage(img);
    return true;
  });

  ipcMain.handle('read-office-file', async (_event, filePath) => {
    const ext = path.extname(filePath).toLowerCase();
    const buffer = fs.readFileSync(filePath);

    if (ext === '.docx') {
      const mammoth = require('mammoth');
      const result = await mammoth.convertToHtml({ buffer });
      return { type: 'docx', name: path.basename(filePath), html: result.value };
    }

    if (ext === '.pptx') {
      const JSZip = require('jszip');
      const zip = await JSZip.loadAsync(buffer);
      const slideFiles = Object.keys(zip.files)
        .filter(f => /^ppt\/slides\/slide\d+\.xml$/i.test(f))
        .sort((a, b) => {
          const na = parseInt(a.match(/slide(\d+)\.xml/i)[1], 10);
          const nb = parseInt(b.match(/slide(\d+)\.xml/i)[1], 10);
          return na - nb;
        });

      const slides = [];
      for (const sf of slideFiles) {
        const xml = await zip.files[sf].async('string');
        const texts = [];
        const regex = /<a:t[^>]*>([\s\S]*?)<\/a:t>/g;
        let m;
        while ((m = regex.exec(xml)) !== null) {
          const t = m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
          if (t) texts.push(t);
        }
        slides.push({ number: slides.length + 1, texts });
      }
      return { type: 'pptx', name: path.basename(filePath), slides };
    }

    throw new Error('Unsupported file type: ' + ext);
  });

  ipcMain.handle('set-shortcuts-paused', (_event, paused) => {
    shortcutsPaused = Boolean(paused);
    registerAppShortcuts(BrowserWindow.getAllWindows()[0]);
  });
  ipcMain.handle('check-fingerprint-available', () => checkWindowsHelloAvailability());
  ipcMain.handle('verify-fingerprint', (_event, message) => {
    const win = mainWindow || BrowserWindow.getAllWindows()[0];
    return verifyWindowsHello(win, message);
  });
  ipcMain.handle('toggle-app-fullscreen', () => {
    const win = mainWindow || BrowserWindow.getAllWindows()[0];
    if (!win || win.isDestroyed()) return false;
    const next = !(win.isFullScreen() || manualFullscreen || htmlFullscreenActive);
    manualFullscreen = next;
    if (!next) htmlFullscreenActive = false;
    win.setFullScreen(next);
    win.webContents.send('webview-fullscreen', next);
    return next;
  });

  ipcMain.handle('convert-office-to-pdf', async (_event, filePath) => {
    try {
      const ext = path.extname(filePath).toLowerCase();
      const isWord = ext === '.doc' || ext === '.docx';
      const stat = fs.statSync(filePath);
      const outDir = path.join(app.getPath('userData'), 'converted-pdfs');
      fs.mkdirSync(outDir, { recursive: true });
      const hash = crypto.createHash('md5').update(`${filePath}:${stat.mtimeMs}`).digest('hex').slice(0, 10);
      const base = path.basename(filePath, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
      const pdfPath = path.join(outDir, `${base}-${hash}.pdf`);

      if (fs.existsSync(pdfPath)) {
        return { ok: true, url: 'file:///' + pdfPath.replace(/\\/g, '/') };
      }

      const srcEsc = filePath.replace(/'/g, "''");
      const dstEsc = pdfPath.replace(/'/g, "''");
      const psScript = isWord
        ? [
            "$ErrorActionPreference = 'Stop'",
            "$word = New-Object -ComObject Word.Application",
            "$word.Visible = $false",
            "$word.DisplayAlerts = 0",
            "$doc = $null",
            "try {",
            `  $doc = $word.Documents.Open('${srcEsc}', $false, $true)`,
            `  $doc.SaveAs2([ref]'${dstEsc}', [ref]17)`,
            "} finally {",
            "  if ($doc -ne $null) { $doc.Close($false) }",
            "  $word.Quit()",
            "}"
          ].join('; ')
        : [
            "$ErrorActionPreference = 'Stop'",
            "$ppt = New-Object -ComObject PowerPoint.Application",
            "$pres = $null",
            "try {",
            `  $pres = $ppt.Presentations.Open('${srcEsc}', $true, $false, $false)`,
            `  $pres.SaveAs('${dstEsc}', 32)`,
            "} finally {",
            "  if ($pres -ne $null) { $pres.Close() }",
            "  $ppt.Quit()",
            "}"
          ].join('; ');

      await new Promise((resolve, reject) => {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { timeout: 60000 }, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });

      if (fs.existsSync(pdfPath)) {
        return { ok: true, url: 'file:///' + pdfPath.replace(/\\/g, '/') };
      }
      return { ok: false, error: 'PDF conversion produced no file.' };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  initAdBlockerEngine();

  const cfg = loadConfig();
  if (cfg?.workspaces) {
    for (const ws of cfg.workspaces) {
      if (ws.ephemeral) {
        if (ws.torProxyEnabled) {
          const partitionKey = ws.partitionId || ws.id;
          const partition = `arc-ephemeral-${partitionKey}`;
          const detected = await detectTorProxyRule(ws.torProxyRule);
          if (detected.ok) {
            await session.fromPartition(partition).setProxy({
              proxyRules: detected.rule,
              proxyBypassRules: '<local>'
            });
          }
        }
        continue;
      }
      const partitionKey = ws.partitionId || ws.id;
      const partition = `persist:arc-${partitionKey}`;
      if (ws.builtInAdBlock) {
        setAdBlockForPartition(partition, true);
      }
      if (Array.isArray(ws.enabledExtensions) && ws.enabledExtensions.length > 0) {
        await loadExtensionsForPartition(partition, ws.enabledExtensions);
      }
    }
  }
  createWindow();

  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'webview') {
      contents.setWindowOpenHandler(({ url, frameName, referrer }) => {
        const lower = (url || '').toLowerCase();
        const isAuthPopup =
          lower.includes('accounts.google.com') ||
          lower.includes('login.microsoftonline.com') ||
          lower.includes('login.live.com') ||
          lower.includes('appleid.apple.com') ||
          lower.includes('github.com/login/oauth') ||
          lower.includes('auth0.com');
        if (isAuthPopup) return { action: 'allow' };

        const adBlockOn = adBlockSessions.has(contents.session);
        if (!url || url === 'about:blank') {
          return adBlockOn ? { action: 'deny' } : { action: 'allow' };
        }

        if (adBlockOn) {
          const check = matchAdRequest(url, referrer?.url || contents.getURL() || '', 'mainFrame');
          if (check.blocked) {
            return { action: 'deny' };
          }
        }

        if (/^(https?|file):\/\//i.test(url)) {
          const win = mainWindow || BrowserWindow.getAllWindows()[0];
          if (win && !win.isDestroyed()) {
            win.webContents.send('webview-open-tab', url);
          }
        }
        return { action: 'deny' };
      });
    }

    contents.on('enter-html-full-screen', () => {
      const win = mainWindow || BrowserWindow.getAllWindows()[0];
      if (!win || win.isDestroyed() || contents.id === win.webContents.id) return;
      htmlFullscreenActive = true;
      win.setFullScreen(true);
      win.webContents.send('webview-fullscreen', true);
    });

    contents.on('leave-html-full-screen', () => {
      const win = mainWindow || BrowserWindow.getAllWindows()[0];
      if (!win || win.isDestroyed() || contents.id === win.webContents.id) return;
      htmlFullscreenActive = false;
      if (!manualFullscreen) {
        win.setFullScreen(false);
        win.webContents.send('webview-fullscreen', false);
      }
    });

    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const parts = [];
      if (input.control) parts.push('Ctrl');
      if (input.shift) parts.push('Shift');
      if (input.alt) parts.push('Alt');
      const key = input.key.length === 1 ? input.key.toUpperCase() : input.key;
      if (!['Control', 'Shift', 'Alt', 'Meta'].includes(key)) {
        parts.push(key);
      }
      const combo = parts.join('+');
      const matched = Object.entries(activeShortcuts).find(([, v]) => v === combo);
      if (matched) {
        if (shortcutsPaused) return;
        const win = mainWindow || BrowserWindow.getAllWindows()[0];
        if (!win) return;
        event.preventDefault();
        triggerShortcut(win, matched[0]);
      }
    });

    contents.on('context-menu', (_ev, params) => {
      if (params.selectionText && params.selectionText.trim()) {
        const text = params.selectionText.trim().slice(0, 500);
        const win = BrowserWindow.getAllWindows()[0];
        const menu = Menu.buildFromTemplate([
          {
            label: 'Search with Google',
            click: () => {
              if (win) win.webContents.send('webview-search', text);
            }
          },
          { label: 'Copy', role: 'copy' }
        ]);
        menu.popup({ window: win });
      }
    });
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  stopBackgroundTor();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
