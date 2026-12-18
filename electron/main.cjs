const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { createEngineSupervisor } = require('./engine-supervisor.cjs');
const { setupAutoUpdate } = require('./auto-update.cjs');

// Development profile: its own Electron data and its own engine data, so work
// on the app never mixes with the data of daily use. It applies to the Vite dev
// flow (`npm run dev:electron`) and to CANVAS_DEV_PROFILE=1. A plain
// `npm run app` from the checkout keeps the normal profile: until an installer
// is in use, that is how the app is used for real.
const isDevProfile =
  !app.isPackaged &&
  (Boolean(process.env.VITE_DEV_SERVER_URL) || process.env.CANVAS_DEV_PROFILE === '1');
const DEV_DATA_DIR = path.join(app.getPath('appData'), 'CanvasInfinity-dev');
if (isDevProfile) {
  app.setPath('userData', `${app.getPath('userData')}-dev`);
}

let mainWindow = null;
// Origin of the app page loaded in the main window (dev server or engine).
let appOrigin = '';
let engineSupervisor = null;
// Ports of the running engine (free ports chosen by the engine at each start).
let enginePorts = null; // { port, gatewayPort }
// Full-privilege UI token for the Go engine. It is passed to the engine through
// CANVAS_UI_TOKEN and to the window over IPC, so the engine never has to hand
// it out on /api/bootstrap, where any local process could read it.
const engineUiToken = crypto.randomBytes(32).toString('hex');
let engineUiTokenActive = false;

// Open only web links in the system browser. Other schemes (file:, ms-msdt:,
// search-ms:, custom protocol handlers) can launch programs on Windows.
function openExternalSafe(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    shell.openExternal(parsed.toString()).catch(() => {});
  }
}

// Permissions the app or the sites in its cards may get without a prompt.
// Electron grants every permission by default, so anything else is denied.
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);

function lockDownPermissions(ses) {
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));
}

// Two webview partitions. Chat accounts and the open web live in WEB_PARTITION.
// Previews of local apps (code an agent wrote, so untrusted) live in
// PREVIEW_PARTITION and never share cookies with the chat accounts.
const WEB_PARTITION = 'persist:canvas-web';
const PREVIEW_PARTITION = 'persist:canvas-preview';

// Ports of Canvas itself on loopback: engine, LLM gateway and the app page
// (Vite in dev). A card must never load these, or its page would get full
// access to the app. The engine ports are free ports picked at each start;
// with a Vite dev server the dev script's engine uses PTY_PORT/LLM_GATEWAY_PORT.
function canvasPorts() {
  const ports = new Set();
  if (enginePorts) {
    ports.add(String(enginePorts.port));
    ports.add(String(enginePorts.gatewayPort));
  }
  if (process.env.VITE_DEV_SERVER_URL) {
    ports.add(process.env.PTY_PORT || '4578');
    ports.add(process.env.LLM_GATEWAY_PORT || '4579');
  }
  return ports;
}

function parseHttpUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

function isLoopbackUrl(rawUrl) {
  const u = parseHttpUrl(rawUrl);
  if (!u) return false;
  const h = u.hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h === '0.0.0.0';
}

function isCanvasUrl(rawUrl) {
  if (!isLoopbackUrl(rawUrl)) return false;
  const u = parseHttpUrl(rawUrl);
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  let appPort = '';
  try {
    if (appOrigin) {
      const a = new URL(appOrigin);
      appPort = a.port || (a.protocol === 'https:' ? '443' : '80');
    }
  } catch {}
  return canvasPorts().has(port) || (appPort !== '' && port === appPort);
}

function partitionForUrl(rawUrl) {
  return isLoopbackUrl(rawUrl) ? PREVIEW_PARTITION : WEB_PARTITION;
}

// A webview partition cannot change after creation, so each session enforces
// its own class of URLs on main-frame requests. This also covers loadURL()
// calls and redirects, which `will-navigate` does not.
function enforceNavigationClass(ses, allowLoopback) {
  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    if (details.resourceType !== 'mainFrame') {
      callback({});
      return;
    }
    // Popups (OAuth) share the session but may leave the class, so the
    // class rule applies to webview cards only; Canvas itself is always off limits.
    const isCard = details.webContents?.getType?.() === 'webview';
    const blocked =
      isCanvasUrl(details.url) || (isCard && isLoopbackUrl(details.url) !== allowLoopback);
    callback({ cancel: blocked });
  });
}

// Where the engine, the gateway script and the UI live: installed app
// (resources next to the executable) or the repository checkout.
function enginePaths() {
  if (app.isPackaged) {
    const res = process.resourcesPath;
    return {
      exe: path.join(res, 'engine', 'canvas-engine.exe'),
      gatewayScript: path.join(res, 'server', 'llm-gateway.mjs'),
      cwd: path.join(res, 'engine'),
      staticDir: '',
    };
  }
  const root = path.resolve(__dirname, '..');
  const dist = path.join(root, 'dist');
  return {
    exe: path.join(root, 'backend', 'canvas-engine.exe'),
    gatewayScript: path.join(root, 'server', 'llm-gateway.mjs'),
    cwd: root,
    staticDir: fs.existsSync(dist) ? dist : '',
  };
}

function startEngine() {
  const p = enginePaths();
  const env = {
    PTY_HOST: '127.0.0.1',
    CANVAS_UI_TOKEN: engineUiToken,
    // The gateway runs on Electron's own Node, so the PC needs no Node install.
    CANVAS_NODE_PATH: process.execPath,
    ELECTRON_RUN_AS_NODE: '1',
    CANVAS_GATEWAY_SCRIPT: p.gatewayScript,
  };
  if (p.staticDir) env.CANVAS_STATIC_DIR = p.staticDir;
  if (isDevProfile) env.CANVAS_DATA_DIR = process.env.CANVAS_DATA_DIR || DEV_DATA_DIR;

  engineSupervisor = createEngineSupervisor({
    command: p.exe,
    cwd: p.cwd,
    env,
    log: (m) => console.log(`[engine] ${m}`),
    onFatal: (message) => {
      engineUiTokenActive = false;
      dialog.showErrorBox(
        'Canvas Infinity',
        `Nao foi possivel iniciar o motor do Canvas Infinity.\n\n${message}\n\nFeche e abra o app de novo. Se persistir, veja logs/engine.log na pasta de dados.`
      );
    },
  });
  engineSupervisor.on('ready', (ports) => {
    const portChanged = !enginePorts || enginePorts.port !== ports.port;
    enginePorts = ports;
    engineUiTokenActive = true;
    // After a restart the engine has a new port, so the window follows it.
    if (portChanged && mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.getURL()) {
      appOrigin = `http://127.0.0.1:${ports.port}`;
      mainWindow.loadURL(appOrigin).catch(() => {});
    }
  });
  engineSupervisor.on('exit', () => {
    engineUiTokenActive = false;
  });
  return engineSupervisor.start().catch((err) => {
    console.error(`[engine] ${err.message}`);
    return null;
  });
}

function createWindow(enginePromise) {
  mainWindow = new BrowserWindow({
    width: 1520,
    height: 960,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#0b0d13',
    title: 'Canvas Infinity · Go ConPTY + Meta Astryx',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0b0d13',
      symbolColor: '#94a3b8',
      height: 40,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: true,
    },
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) appOrigin = new URL(devUrl).origin;

  // The main window must never leave the app: a page loaded there would get the
  // preload API, including the engine token.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    let origin = '';
    try {
      origin = new URL(url).origin;
    } catch {}
    if (origin !== appOrigin) event.preventDefault();
  });
  let loadStarted = false;

  const loadWithRetry = (targetUrl, retriesLeft = 20) => {
    if (!mainWindow || mainWindow.isDestroyed() || loadStarted) return;
    loadStarted = true;
    mainWindow.loadURL(targetUrl).catch(() => {
      loadStarted = false;
      if (retriesLeft > 0) {
        setTimeout(() => loadWithRetry(targetUrl, retriesLeft - 1), 350);
      }
    });
  };

  if (devUrl) {
    loadWithRetry(devUrl);
  } else {
    // Load the page once the engine reported its port.
    enginePromise.then((ports) => {
      if (!ports) return;
      appOrigin = `http://127.0.0.1:${ports.port}`;
      loadWithRetry(appOrigin, 5);
    });
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: 'deny' };
  });

  // Webviews come only from the app's cards. Whatever the renderer asks for,
  // they get no preload, no Node and a partition the main process picks from
  // the host of src (never from what the renderer asked for).
  mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    const partition = partitionForUrl(params.src);
    webPreferences.partition = partition;
    params.partition = partition;
    let protocol = '';
    try {
      protocol = new URL(params.src || 'about:blank').protocol;
    } catch {}
    if (params.src && protocol !== 'http:' && protocol !== 'https:') {
      event.preventDefault();
    }
    if (params.src && isCanvasUrl(params.src)) {
      event.preventDefault();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

ipcMain.handle('dialog:openDirectory', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Select Project Repository',
  });
  if (canceled) return null;
  return filePaths[0];
});

ipcMain.handle('app:getInitialCwd', () => process.cwd());

// Only the main window may read the engine token, and only when this app
// started the engine (an engine started elsewhere keeps its own token).
ipcMain.handle('app:getSessionToken', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return null;
  let origin = '';
  try {
    origin = new URL(event.senderFrame?.url || '').origin;
  } catch {}
  // Only the app page itself, never a navigated-away or embedded frame.
  if (!appOrigin || origin !== appOrigin || event.senderFrame !== mainWindow.webContents.mainFrame) {
    return null;
  }
  return engineUiTokenActive ? engineUiToken : null;
});

let authWindow = null;

function extractRootDomain(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
    const parts = host.split('.');
    if (parts.length >= 2) {
      return parts.slice(-2).join('.');
    }
    return host;
  } catch {
    return '';
  }
}

ipcMain.handle('accounts:getStatus', async (_, presets) => {
  const webSession = session.fromPartition(WEB_PARTITION);
  const result = {};
  if (!Array.isArray(presets)) return result;

  for (const p of presets) {
    const domain = extractRootDomain(p.url);
    if (!domain) {
      result[p.id] = { connected: false, cookieCount: 0 };
      continue;
    }
    try {
      const cookies = await webSession.cookies.get({ domain });
      const hasSessionCookie = cookies.some((c) => {
        const n = c.name.toLowerCase();
        return (
          n.includes('session') ||
          n.includes('auth') ||
          n.includes('token') ||
          n === 'sid' ||
          n === '__secure-1psid' ||
          n === '__secure-3psid' ||
          n === 'sessionkey' ||
          n === 'sso'
        );
      });
      result[p.id] = {
        connected: hasSessionCookie || cookies.length >= 4,
        cookieCount: cookies.length,
      };
    } catch {
      result[p.id] = { connected: false, cookieCount: 0 };
    }
  }
  return result;
});

ipcMain.handle('accounts:openAuthWindow', async (_, { url, title }) => {
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    return { ok: false };
  }
  if (authWindow && !authWindow.isDestroyed()) {
    authWindow.setTitle(`Sign in · ${title || url}`);
    authWindow.loadURL(url).catch(() => {});
    authWindow.focus();
  } else {
    authWindow = new BrowserWindow({
      width: 1040,
      height: 760,
      parent: mainWindow || undefined,
      title: `Sign in · ${title || url}`,
      backgroundColor: '#0b0d13',
      autoHideMenuBar: true,
      webPreferences: {
        partition: WEB_PARTITION,
        nodeIntegration: false,
        contextIsolation: true,
      },
    });
    authWindow.loadURL(url).catch(() => {});
    authWindow.on('closed', () => {
      authWindow = null;
    });
  }

  return new Promise((resolve) => {
    if (!authWindow || authWindow.isDestroyed()) {
      resolve({ ok: true });
      return;
    }
    authWindow.once('closed', () => resolve({ ok: true }));
  });
});

ipcMain.handle('accounts:clearSession', async (_, { url }) => {
  const webSession = session.fromPartition(WEB_PARTITION);
  try {
    const origin = new URL(url).origin;
    await webSession.clearStorageData({ origin });
    const domain = extractRootDomain(url);
    if (domain) {
      const cookies = await webSession.cookies.get({ domain });
      for (const c of cookies) {
        const cookieUrl = `https://${c.domain.replace(/^\./, '')}${c.path || '/'}`;
        await webSession.cookies.remove(cookieUrl, c.name).catch(() => {});
      }
    }
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

app.on('web-contents-created', (_, contents) => {
  if (contents.getType() !== 'webview') return;

  // The partition was fixed at attach time from the first URL.
  const isPreview = contents.session === session.fromPartition(PREVIEW_PARTITION);
  const partition = isPreview ? PREVIEW_PARTITION : WEB_PARTITION;
  // Preview cards stay on loopback, web cards stay off it. Anything else is
  // handed to the system browser, so no card mixes the two cookie jars.
  const allowedHere = (url) =>
    parseHttpUrl(url) !== null && !isCanvasUrl(url) && isLoopbackUrl(url) === isPreview;
  const guard = (event, url) => {
    if (allowedHere(url)) return;
    event.preventDefault();
    if (parseHttpUrl(url) && !isCanvasUrl(url)) openExternalSafe(url);
  };

  // Cards browse the web only: no file:, data: or custom schemes.
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);

  // Keep user inside Canvas Infinity: allow OAuth sign-in popups in-app sharing the same
  // session as the card that opened them, and navigate normal target="_blank" links
  // inside the same card.
  contents.setWindowOpenHandler(({ url }) => {
    const isAuthPopup =
      /accounts\.google\.com|auth0\.com|login\.microsoftonline\.com|appleid\.apple\.com|auth\.openai\.com|claude\.ai\/login|github\.com\/login/i.test(
        url
      );
    if (isAuthPopup && parseHttpUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 680,
          autoHideMenuBar: true,
          webPreferences: {
            partition,
            nodeIntegration: false,
            contextIsolation: true,
          },
        },
      };
    }
    if (allowedHere(url)) {
      contents.loadURL(url).catch(() => {});
    } else if (parseHttpUrl(url) && !isCanvasUrl(url)) {
      openExternalSafe(url);
    }
    return { action: 'deny' };
  });
});

app.whenReady().then(() => {
  // Strip Electron token from webview partition UA so Google/Claude/ChatGPT auth flows work cleanly
  const webSession = session.fromPartition(WEB_PARTITION);
  const cleanUA = webSession.getUserAgent().replace(/\s*Electron\/[^\s]+/g, '');
  webSession.setUserAgent(cleanUA);
  lockDownPermissions(webSession);
  enforceNavigationClass(webSession, false);

  // Preview session: same lockdown, so a local app cannot get camera, mic or
  // location. Same UA cleanup, because a preview may run an OAuth popup
  // (Google blocks sign-in from user agents that contain "Electron").
  const previewSession = session.fromPartition(PREVIEW_PARTITION);
  previewSession.setUserAgent(previewSession.getUserAgent().replace(/\s*Electron\/[^\s]+/g, ''));
  lockDownPermissions(previewSession);
  enforceNavigationClass(previewSession, true);

  lockDownPermissions(session.defaultSession);

  // With a Vite dev server the dev script owns the engine.
  const enginePromise = process.env.VITE_DEV_SERVER_URL ? Promise.resolve(null) : startEngine();
  createWindow(enginePromise);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(enginePromise);
  });
  setupAutoUpdate({ isPackaged: app.isPackaged, log: (m) => console.log(`[update] ${m}`) });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

let quitting = false;
app.on('before-quit', (event) => {
  if (quitting || !engineSupervisor) return;
  // Wait for the engine (and its children) to exit before the app does.
  event.preventDefault();
  quitting = true;
  engineSupervisor.stop().finally(() => app.quit());
});
