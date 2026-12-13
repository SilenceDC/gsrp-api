const { app, BrowserWindow, Menu, safeStorage, shell, dialog } = require("electron");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const SERVICE_ORIGIN = "https://gsrp-api.gsrp.workers.dev";
const APP_START_PATH = "/cad/";
const PENDING_AUTH_PATH = path.join(app.getPath("userData"), "pending-discord-login.bin");
const LOGIN_TTL_MS = 10 * 60 * 1000;

let mainWindow = null;
let pendingAuth = null;

app.setAppUserModelId("com.gsrp.operations");
const hasSingleInstance = app.requestSingleInstanceLock();

function isServiceUrl(value) {
  try {
    return new URL(value).origin === SERVICE_ORIGIN;
  } catch {
    return false;
  }
}

function safeAppPath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return APP_START_PATH;
  if (!/^\/(cad|government)(\/|$)/.test(value)) return APP_START_PATH;
  return value;
}

function sha256Base64Url(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("base64url");
}

async function savePendingAuth(value) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("Windows secure storage is unavailable.");
  await fs.mkdir(path.dirname(PENDING_AUTH_PATH), { recursive: true });
  const encrypted = safeStorage.encryptString(JSON.stringify(value));
  await fs.writeFile(PENDING_AUTH_PATH, encrypted, { mode: 0o600 });
}

async function readPendingAuth() {
  if (pendingAuth && pendingAuth.expiresAt > Date.now()) return pendingAuth;
  pendingAuth = null;
  try {
    if (!safeStorage.isEncryptionAvailable()) return null;
    const encrypted = await fs.readFile(PENDING_AUTH_PATH);
    const saved = JSON.parse(safeStorage.decryptString(encrypted));
    if (typeof saved.state !== "string" || typeof saved.verifier !== "string" ||
        typeof saved.next !== "string" || !Number.isFinite(saved.expiresAt) ||
        saved.expiresAt <= Date.now()) {
      await clearPendingAuth();
      return null;
    }
    pendingAuth = saved;
    return saved;
  } catch {
    return null;
  }
}

async function clearPendingAuth() {
  pendingAuth = null;
  try { await fs.unlink(PENDING_AUTH_PATH); } catch { /* No pending login file. */ }
}

async function beginDesktopLogin(requestedNext) {
  const next = safeAppPath(requestedNext);
  const state = crypto.randomBytes(32).toString("base64url");
  const verifier = crypto.randomBytes(32).toString("base64url");
  const auth = { state, verifier, next, expiresAt: Date.now() + LOGIN_TTL_MS };
  await savePendingAuth(auth);
  pendingAuth = auth;

  const loginUrl = new URL("/auth/discord", SERVICE_ORIGIN);
  loginUrl.searchParams.set("next", next);
  loginUrl.searchParams.set("desktop", "1");
  loginUrl.searchParams.set("desktop_state", state);
  loginUrl.searchParams.set("code_challenge", sha256Base64Url(verifier));
  await shell.openExternal(loginUrl.toString());
}

async function finishDesktopLogin(rawUrl) {
  let callback;
  try { callback = new URL(rawUrl); } catch { return; }
  if (callback.protocol !== "gsrp:" || callback.hostname !== "auth") return;

  const code = callback.searchParams.get("code") || "";
  const state = callback.searchParams.get("state") || "";
  if (!/^[A-Za-z0-9_-]{20,128}$/.test(code)) return;
  const auth = await readPendingAuth();
  if (!auth || auth.state !== state || auth.expiresAt <= Date.now()) {
    await dialog.showMessageBox(mainWindow, {
      type: "warning",
      title: "Sign-in expired",
      message: "This GSRP sign-in request expired. Please sign in again from the app."
    });
    return;
  }

  try {
    const response = await fetch(SERVICE_ORIGIN + "/api/v1/desktop-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ code, verifier: auth.verifier }),
      signal: AbortSignal.timeout(15000)
    });
    const result = await response.json();
    if (!response.ok || !result.ok || typeof result.session !== "string") {
      throw new Error(result.error || "Discord sign-in could not be completed.");
    }

    await mainWindow.webContents.session.cookies.set({
      url: SERVICE_ORIGIN,
      name: "gsrp_session",
      value: result.session,
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      expirationDate: Number(result.expiresAt) / 1000
    });
    await clearPendingAuth();
    await mainWindow.loadURL(new URL(auth.next, SERVICE_ORIGIN).toString());
  } catch (error) {
    await dialog.showMessageBox(mainWindow, {
      type: "error",
      title: "Sign-in failed",
      message: error instanceof Error ? error.message : "Discord sign-in could not be completed."
    });
  }
}

function openExternalHttps(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "mailto:") shell.openExternal(url.toString());
  } catch { /* Ignore malformed links. */ }
}

function installAppMenu() {
  const menu = Menu.buildFromTemplate([
    {
      label: "GSRP",
      submenu: [
        { label: "CAD", click: () => mainWindow?.loadURL(SERVICE_ORIGIN + "/cad/") },
        { label: "Government Portal", click: () => mainWindow?.loadURL(SERVICE_ORIGIN + "/government/") },
        { type: "separator" },
        { role: "quit" }
      ]
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" }
      ]
    },
    {
      label: "Navigate",
      submenu: [
        { label: "Back", accelerator: "Alt+Left", click: () => { if (mainWindow?.webContents.canGoBack()) mainWindow.webContents.goBack(); } },
        { label: "Forward", accelerator: "Alt+Right", click: () => { if (mainWindow?.webContents.canGoForward()) mainWindow.webContents.goForward(); } }
      ]
    }
  ]);
  Menu.setApplicationMenu(menu);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 960,
    minWidth: 980,
    minHeight: 680,
    backgroundColor: "#080b10",
    title: "GSRP Operations",
    icon: path.join(__dirname, "icon.ico"),
    autoHideMenuBar: false,
    webPreferences: {
      partition: "persist:gsrp-operations",
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true
    }
  });

  mainWindow.webContents.on("will-navigate", (event, destination) => {
    if (isServiceUrl(destination)) {
      const url = new URL(destination);
      if (url.pathname === "/auth/discord") {
        event.preventDefault();
        void beginDesktopLogin(url.searchParams.get("next")).catch(error => {
          void dialog.showMessageBox(mainWindow, {
            type: "error",
            title: "Unable to start sign-in",
            message: error instanceof Error ? error.message : "Could not open Discord sign-in."
          });
        });
      }
      return;
    }
    event.preventDefault();
    openExternalHttps(destination);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isServiceUrl(url)) {
      const target = new URL(url);
      if (target.pathname === "/auth/discord") {
        void beginDesktopLogin(target.searchParams.get("next")).catch(error => {
          void dialog.showMessageBox(mainWindow, {
            type: "error",
            title: "Unable to start sign-in",
            message: error instanceof Error ? error.message : "Could not open Discord sign-in."
          });
        });
      } else {
        void mainWindow.loadURL(target.toString());
      }
    } else {
      openExternalHttps(url);
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-attach-webview", event => event.preventDefault());
  mainWindow.on("closed", () => { mainWindow = null; });
  void mainWindow.loadURL(SERVICE_ORIGIN + APP_START_PATH);
}

if (!hasSingleInstance) {
  app.quit();
} else {
  app.on("second-instance", (_event, commandLine) => {
    const deepLink = commandLine.find(value => value.startsWith("gsrp://"));
    if (deepLink) void finishDesktopLogin(deepLink);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on("open-url", (event, url) => {
    event.preventDefault();
    void finishDesktopLogin(url);
  });

  app.whenReady().then(() => {
    app.setAsDefaultProtocolClient("gsrp");
    installAppMenu();
    createWindow();
    const deepLink = process.argv.find(value => value.startsWith("gsrp://"));
    if (deepLink) void finishDesktopLogin(deepLink);
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
