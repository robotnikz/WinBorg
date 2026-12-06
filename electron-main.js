/**
 * REAL BACKEND FOR WINBORG
 */

const { app, BrowserWindow, ipcMain, shell, Tray, Menu, safeStorage, nativeImage, dialog, Notification, powerSaveBlocker, powerMonitor, net } = require('electron');
const { autoUpdater } = require('electron-updater');
const { spawn, exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { getScheduledJobIdFromArgv } = require('./main/launchArgs');
const { safeReadJsonWithBackupSync, atomicWriteFileSync } = require('./main/persistence');
const { createProcessManager } = require('./main/processManager');
const {
    shouldTriggerScheduledJob,
    tryStartJob,
    finishJob,
    isWithinActiveScheduleWindow,
} = require('./main/scheduler');
const { createWindowsTaskScheduler } = require('./main/windowsTaskScheduler');
const { createSystemHandlers } = require('./main/systemHandlers');
const { resolveSshKeyInstallOptions, normalizeSshKey } = require('./main/sshHelpers');
const { createMountPreflight } = require('./main/mountPreflight');

// --- TEST MODE: isolate userData so repeated E2E launches don't fight the single-instance lock.
// This runs before requestSingleInstanceLock() and is intentionally best-effort.
if (process.env.NODE_ENV === 'test') {
    try {
        const uniqueUserDataDir = path.join(
            os.tmpdir(),
            `winborg-test-userdata-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
        );
        app.setPath('userData', uniqueUserDataDir);
    } catch (e) {
        // best-effort
    }
}

// --- SINGLE INSTANCE LOCK ---
// In E2E test mode we intentionally skip this lock. Fast launch/close cycles
// can race with lock cleanup and make Electron quit intermittently.
const isTestMode = process.env.NODE_ENV === 'test';
if (!isTestMode) {
    const gotTheLock = app.requestSingleInstanceLock();

    if (!gotTheLock) {
        // If we don't get the lock, another instance is already running.
        // We quit this new instance immediately.
        app.quit();
    } else {
        // This is the first instance.
        // Set up a listener for any subsequent attempts to launch a second instance.
        app.on('second-instance', (event, commandLine, workingDirectory) => {
            const scheduledJobId = getScheduledJobIdFromArgv(commandLine);
            if (scheduledJobId) {
                executeScheduledJobById(scheduledJobId).catch((error) => {
                    console.error('[Scheduler] Failed to execute scheduled job from second instance', error);
                });
                return;
            }

            // Someone tried to run a second instance. We should focus our window.
            if (mainWindow) {
                if (mainWindow.isMinimized()) mainWindow.restore();
                mainWindow.focus();
                new Notification({
                    title: 'WinBorg Manager',
                    body: 'WinBorg Manager is already running. Focusing the existing window.'
                }).show();
            }
        });
    }
}

// OPTIONAL: Nodemailer for Emails
let nodemailer;
try {
    nodemailer = require('nodemailer');
} catch (e) {
    console.warn("[WinBorg] Nodemailer module not found. Email notifications will be disabled until 'npm install' is run.");
}

// --- CONFIGURATION ---
const GITHUB_REPO = "robotnikz/WinBorg"; 

// Fix for Windows Notifications Title / Grouping
if (process.platform === 'win32') {
    app.setAppUserModelId('com.winborg.manager');
}

let mainWindow;
let tray = null;
let isQuitting = false;
let closeToTray = false; 

// --- SCHEDULER STATE ---
let scheduledJobs = [];
let availableRepos = [];
let schedulerInterval = null;

const lastSchedulerTriggerKeyByJob = new Map();
const runningBackgroundJobIds = new Set();
const activeScheduledJobCommands = new Map();

const activeMounts = new Map();
const expectedMountExitIds = new Set();
const activeProcesses = new Map();
let powerBlockerId = null;

// Borg operations against the same repository/cache should not overlap.
// Borg uses repo + local cache locks; serializing per repo avoids flaky lock timeouts.
const borgQueueByKey = new Map();

function inferBorgQueueKey(args, repoId) {
    if (repoId) return String(repoId);
    const list = Array.isArray(args) ? args : [];

    // Prefer explicit repo/archive specs.
    for (const arg of list) {
        if (typeof arg !== 'string') continue;
        if (arg.includes('::')) {
            // repo::archive -> use repo part for key
            return arg.split('::')[0] || arg;
        }
        if (arg.startsWith('ssh://')) return arg;
        // scp-ish: user@host:/path
        if (/^[^\s@]+@[^\s:]+:.+/.test(arg)) return arg;
    }

    // Fallback: last non-flag argument (best-effort)
    for (let i = list.length - 1; i >= 0; i--) {
        const arg = list[i];
        if (typeof arg !== 'string') continue;
        if (arg.startsWith('-')) continue;
        return arg;
    }

    return 'global';
}

function enqueueBorgByKey(queueKey, fn) {
    const key = queueKey || 'global';
    const prev = borgQueueByKey.get(key) || Promise.resolve();
    const next = prev
        .catch(() => {})
        .then(fn);

    borgQueueByKey.set(
        key,
        next.finally(() => {
            if (borgQueueByKey.get(key) === next) borgQueueByKey.delete(key);
        })
    );

    return next;
}

const processManager = createProcessManager({
    updatePowerBlocker,
    processMap: activeProcesses,
    spawn,
});

const {
    killChildProcess,
    stopTrackedProcessEntry,
    registerManagedChild,
    spawnCapture,
} = processManager;

const windowsTaskScheduler = createWindowsTaskScheduler({
    spawnCapture,
    logger: console,
});

// --- PERSISTENCE PATHS ---
const userDataPath = app.getPath('userData');
const secretsPath = path.join(userDataPath, 'secrets.json');
const notificationsPath = path.join(userDataPath, 'notifications.json');
const databasePath = path.join(userDataPath, 'data.json'); // Main DB for Repos, Jobs, Settings

const { getPreferredWslDistro } = require('./wsl-helper');

const systemHandlers = createSystemHandlers({
    spawnCapture,
    spawn,
    exec,
    registerManagedChild,
    activeProcesses,
    getPreferredWslDistro,
    logger: console,
});

const mountPreflight = createMountPreflight({
    spawnCapture,
    getPreferredWslDistro,
});

function deepClone(value) {
    return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function safeSendToRenderer(channel, payload) {
    try {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
            mainWindow.webContents.send(channel, payload);
        }
    } catch (e) {
        // Best-effort only
    }
}

function getTaskSchedulerLaunchContext() {
    const exePath = app.getPath('exe');
    const candidateAppPath = (typeof app.getAppPath === 'function') ? app.getAppPath() : null;
    const appPathArg = !app.isPackaged && candidateAppPath && fs.existsSync(candidateAppPath)
        ? candidateAppPath
        : null;

    return {
        executablePath: exePath,
        appPathArg,
    };
}

async function syncWindowsTaskSchedulerJobs(previousJobs = [], nextJobs = []) {
    return windowsTaskScheduler.syncJobs(previousJobs, nextJobs, getTaskSchedulerLaunchContext());
}

async function wslWriteFile(wslBaseArgs, filePath, content, { timeoutMs = 30000, restrictPerms = true } = {}) {
    // NOTE: filePath may contain '~' which is NOT expanded when used as a positional parameter.
    // Expand it explicitly and ensure the parent directory exists.
    const script = restrictPerms
        ? 'umask 077; dest="$1"; if [[ "$dest" == ~* ]]; then dest="${dest/#~/$HOME}"; fi; mkdir -p "$(dirname "$dest")"; cat > "$dest"'
        : 'dest="$1"; if [[ "$dest" == ~* ]]; then dest="${dest/#~/$HOME}"; fi; mkdir -p "$(dirname "$dest")"; cat > "$dest"';
    const res = await spawnCapture('wsl', [...wslBaseArgs, '--exec', 'bash', '-c', script, 'winborg', filePath], {
        timeoutMs,
        stdin: content
    });
    if (res.error || res.code !== 0) {
        const detail = (res.stderr || res.stdout || res.error || '').toString().slice(0, 2000);
        throw new Error(`Failed to write file in WSL: ${filePath}. ${detail}`);
    }
}

async function wslCleanupFiles(wslBaseArgs, files, { timeoutMs = 15000 } = {}) {
    const list = (Array.isArray(files) ? files : []).filter(Boolean);
    if (list.length === 0) return;
    try {
        await spawnCapture('wsl', [...wslBaseArgs, '--exec', 'rm', '-f', ...list], { timeoutMs });
    } catch (e) {
        // Best-effort only
    }
}

// --- IN-MEMORY CACHE ---
let secretsCache = {};
let dbCache = {
    repos: [],
    jobs: [],
    archives: [],
    activityLogs: [],
    connections: [],
    settings: {
        useWsl: true,
        borgPath: 'borg',
        disableHostCheck: false,
        closeToTray: false,
        startWithWindows: false,
        startMinimized: false,
        limitBandwidth: false,
        bandwidthLimit: 1000,
        stopOnBattery: true,
        stopOnLowSignal: false,
        // UI prefs
        hideConnectionCreatedModal: false
    }
};

// Notification Config
let notificationConfig = {
    notifyOnSuccess: true, 
    notifyOnError: true,   
    notifyOnUpdate: false,
    discordEnabled: false,
    discordWebhook: '',
    emailEnabled: false,
    smtpHost: '',
    smtpPort: 587,
    smtpUser: '',
    smtpFrom: '',
    smtpTo: ''
};

const DEFAULT_DB_CACHE = deepClone(dbCache);
const DEFAULT_NOTIFICATION_CONFIG = deepClone(notificationConfig);

function normalizeSecretsCache(value) {
    if (!isPlainObject(value)) return {};
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (typeof k === 'string' && typeof v === 'string') out[k] = v;
    }
    return out;
}

function normalizeNotificationConfig(value) {
    const base = deepClone(DEFAULT_NOTIFICATION_CONFIG);
    if (!isPlainObject(value)) return base;

    const copyString = (key) => { if (typeof value[key] === 'string') base[key] = value[key]; };
    const copyBool = (key) => { if (typeof value[key] === 'boolean') base[key] = value[key]; };
    const copyNumber = (key) => { if (typeof value[key] === 'number' && Number.isFinite(value[key])) base[key] = value[key]; };

    copyBool('notifyOnSuccess');
    copyBool('notifyOnError');
    copyBool('notifyOnUpdate');
    copyBool('discordEnabled');
    copyString('discordWebhook');
    copyBool('emailEnabled');
    copyString('smtpHost');
    copyNumber('smtpPort');
    copyString('smtpUser');
    copyString('smtpFrom');
    copyString('smtpTo');

    return base;
}

function normalizeDbCache(value) {
    const base = deepClone(DEFAULT_DB_CACHE);
    if (!isPlainObject(value)) return base;

    base.repos = Array.isArray(value.repos) ? value.repos : base.repos;
    base.jobs = Array.isArray(value.jobs) ? value.jobs : base.jobs;
    base.archives = Array.isArray(value.archives) ? value.archives : base.archives;
    base.activityLogs = Array.isArray(value.activityLogs) ? value.activityLogs : base.activityLogs;
    base.connections = Array.isArray(value.connections) ? value.connections : base.connections;

    if (isPlainObject(value.settings)) {
        base.settings = { ...base.settings, ...value.settings };
    }

    // --- MIGRATION (v1.?.?): derive connections from legacy repo URLs ---
    // Older versions stored SSH host/user/port inside repo.url only.
    // On upgrade we create a connections[] list and backfill repo.connectionId.
    try {
        migrateConnectionsFromRepos(base);
    } catch (e) {
        // Best-effort only; never block app startup.
        console.warn('[DB] Connection migration failed:', e);
    }

    return base;
}

function normalizeServerUrl(serverUrl) {
    const s = String(serverUrl || '').trim();
    if (!s) return '';
    // Ensure it starts with ssh://
    if (!/^ssh:\/\//i.test(s)) return s;
    // Remove trailing slash
    return s.endsWith('/') ? s.slice(0, -1) : s;
}

function parseServerUrlFromRepoUrl(repoUrl) {
    const u = String(repoUrl || '').trim();
    if (!u.toLowerCase().startsWith('ssh://')) return null;
    const afterProto = u.substring('ssh://'.length);
    const slashIndex = afterProto.indexOf('/');
    if (slashIndex === -1) return normalizeServerUrl(u);
    const hostPart = afterProto.substring(0, slashIndex);
    return normalizeServerUrl(`ssh://${hostPart}`);
}

function fnv1a32(str) {
    // Simple deterministic hash for stable IDs (non-crypto).
    let h = 0x811c9dc5;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        // h *= 16777619 (with 32-bit overflow)
        h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h >>> 0;
}

function stableConnectionId(serverUrl) {
    const norm = normalizeServerUrl(serverUrl);
    const hash = fnv1a32(norm).toString(16).padStart(8, '0');
    return `conn_${hash}`;
}

function guessConnectionName(serverUrl) {
    const s = normalizeServerUrl(serverUrl);
    if (!s.toLowerCase().startsWith('ssh://')) return s || 'SSH Connection';
    // Prefer user@host:port for uniqueness
    return s.replace(/^ssh:\/\//i, '');
}

function migrateConnectionsFromRepos(db) {
    if (!db || !Array.isArray(db.repos)) return;
    if (!Array.isArray(db.connections)) db.connections = [];

    const existing = new Map();
    for (const c of db.connections) {
        const serverUrl = normalizeServerUrl(c?.serverUrl);
        if (serverUrl) existing.set(serverUrl, c);
    }

    let changed = false;

    for (const repo of db.repos) {
        if (!repo || typeof repo !== 'object') continue;
        if (repo.connectionId) continue;
        const serverUrl = parseServerUrlFromRepoUrl(repo.url);
        if (!serverUrl) continue;

        let conn = existing.get(serverUrl);
        if (!conn) {
            const now = new Date().toISOString();
            conn = {
                id: stableConnectionId(serverUrl),
                name: guessConnectionName(serverUrl),
                serverUrl,
                createdAt: now,
                updatedAt: now,
            };
            db.connections.push(conn);
            existing.set(serverUrl, conn);
            changed = true;
        }

        repo.connectionId = conn.id;
        changed = true;
    }

    // De-duplicate connections by serverUrl (if a user imported/merged data)
    if (db.connections.length > 1) {
        const seen = new Set();
        const deduped = [];
        for (const c of db.connections) {
            const serverUrl = normalizeServerUrl(c?.serverUrl);
            if (!serverUrl) continue;
            if (seen.has(serverUrl)) {
                changed = true;
                continue;
            }
            seen.add(serverUrl);
            deduped.push({
                ...c,
                id: typeof c.id === 'string' && c.id ? c.id : stableConnectionId(serverUrl),
                name: typeof c.name === 'string' && c.name ? c.name : guessConnectionName(serverUrl),
                serverUrl,
            });
        }
        db.connections = deduped;
    }

    return changed;
}

// --- LOAD DATA ON STARTUP ---
function loadData() {
    // 1. Secrets
    try {
        const loadedSecrets = safeReadJsonWithBackupSync(secretsPath, {});
        secretsCache = normalizeSecretsCache(loadedSecrets);
    } catch (e) { console.error("Failed to load secrets", e); }

    // 2. Notifications
    try {
        const loadedNotifications = safeReadJsonWithBackupSync(notificationsPath, {});
        notificationConfig = normalizeNotificationConfig(loadedNotifications);
    } catch (e) { console.error("Failed to load notifications", e); }

    // 3. Main Database (Repos, Jobs, Settings)
    try {
        const loadedDb = safeReadJsonWithBackupSync(databasePath, {});
        dbCache = normalizeDbCache(loadedDb);

        // Sync internal variables
        closeToTray = dbCache?.settings?.closeToTray || false;
        availableRepos = dbCache?.repos || [];
        scheduledJobs = dbCache?.jobs || [];
        applyAutoStartSettings(); // Apply autostart setting on load
    } catch (e) { console.error("Failed to load database", e); }
}

loadData();

// --- AUTOSTART LOGIC ---
function applyAutoStartSettings() {
    if (process.platform === 'win32') {
        const settings = dbCache.settings;
        const openAtLogin = !!settings.startWithWindows;
        const shouldStartHidden = openAtLogin && !!settings.startMinimized;

        // In packaged builds, app.getPath('exe') points to the app executable.
        // In dev/unpackaged runs it typically points to electron.exe, which must be
        // given an app path argument. Otherwise Windows startup will launch the
        // Electron binary without a target and show the Electron "path-to-app" screen.
        const isPackaged = !!app.isPackaged;
        const exePath = app.getPath('exe');

        const args = [];
        if (openAtLogin) {
            if (!isPackaged) {
                // Prefer the same app path Electron uses for this running instance.
                const candidateArgvPath = process.argv && typeof process.argv[1] === 'string' ? process.argv[1] : null;
                const candidateAppPath = (typeof app.getAppPath === 'function') ? app.getAppPath() : null;

                const appPathArg =
                    (candidateArgvPath && fs.existsSync(candidateArgvPath)) ? candidateArgvPath :
                    (candidateAppPath && fs.existsSync(candidateAppPath)) ? candidateAppPath :
                    null;

                if (appPathArg) args.push(appPathArg);
            }
            if (shouldStartHidden) args.push('--hidden');
        }

        app.setLoginItemSettings({
            openAtLogin,
            path: exePath,
            args
        });
    }
}

// --- PERSISTENCE HELPERS ---
function persistSecrets() {
    try { atomicWriteFileSync(secretsPath, JSON.stringify(secretsCache), { makeBackup: true }); } catch (e) { console.error(e); }
}

function persistNotifications() {
    try { atomicWriteFileSync(notificationsPath, JSON.stringify(notificationConfig), { makeBackup: true }); } catch (e) { console.error(e); }
}

function persistDb() {
    try { atomicWriteFileSync(databasePath, JSON.stringify(dbCache, null, 2), { makeBackup: true }); } catch (e) { console.error(e); }
}

function syncRuntimeStateFromDb() {
    closeToTray = dbCache?.settings?.closeToTray || false;
    availableRepos = dbCache?.repos || [];
    scheduledJobs = dbCache?.jobs || [];
    applyAutoStartSettings();
    updateTrayMenu();
    startScheduler();
}

// Helper: Get decrypted password
function getDecryptedPassword(id) {
    if (!id || !secretsCache[id]) return null;
    try {
        if (safeStorage.isEncryptionAvailable()) {
            const buffer = Buffer.from(secretsCache[id], 'hex');
            return safeStorage.decryptString(buffer);
        }
    } catch (e) {
        console.error("Failed to decrypt password for " + id, e);
    }
    return null;
}

const isDev = !app.isPackaged && process.env.NODE_ENV !== 'test';

// Expose app version to renderer (prefer this over build-time env vars).
ipcMain.handle('get-app-version', async () => {
    try {
        return (typeof app.getVersion === 'function') ? app.getVersion() : null;
    } catch (e) {
        return null;
    }
});

// Expose preferred WSL distro name to renderer (for correct Explorer paths).
ipcMain.handle('get-preferred-wsl-distro', async () => {
    try {
        return await getPreferredWslDistro();
    } catch (e) {
        return 'Ubuntu'; // Fallback
    }
});

function escapePythonSingleQuotedString(value) {
    return String(value ?? '')
        .replace(/\\/g, "\\\\")
        .replace(/'/g, "\\'")
        .replace(/\r/g, "\\r")
        .replace(/\n/g, "\\n");
}

function getIconPath() {
    const candidates = isDev
        ? [path.join(__dirname, 'public/icon.png')]
        : app.isPackaged
            ? [path.join(process.resourcesPath, 'app-dist', 'icon.png')]
            : [path.join(__dirname, 'app-dist', 'icon.png'), path.join(__dirname, 'public/icon.png')];

    return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function createWindow(shouldStartMinimized = false) {
  const iconPath = getIconPath();
  
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    frame: false, 
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false, 
            webSecurity: true
    },
    backgroundColor: '#f3f3f3',
    icon: iconPath,
    titleBarStyle: 'hidden',
    titleBarOverlay: false,
    show: !shouldStartMinimized
  });

  if (isDev) {
        const devUrl = process.env.VITE_DEV_SERVER_URL || 'http://localhost:5174';
        mainWindow.loadURL(devUrl);
  } else {
    const packagedRendererPath = path.join(process.resourcesPath, 'app-dist', 'index.html');
    const localRendererPath = path.join(__dirname, 'app-dist', 'index.html');
    mainWindow.loadFile(app.isPackaged ? packagedRendererPath : localRendererPath);
  }

  mainWindow.on('close', (event) => {
      if (!isQuitting) {
          if (closeToTray) {
              event.preventDefault();
              mainWindow.hide();
              new Notification({ 
                  title: 'WinBorg', 
                  body: 'Running in background. Click tray icon to open.',
                  icon: getIconPath() || undefined
              }).show();
              return false;
          }
      }
  });
}

// ... [Notification Logic & Power Save Blocker remains mostly same, summarized for brevity] ...

async function sendDiscordWebhook(title, message, isSuccess) {
    if (!notificationConfig.discordEnabled || !notificationConfig.discordWebhook) return;
    const color = isSuccess ? 5763719 : 15548997;
    const safeMessage = message.length > 2000 ? message.substring(0, 1990) + "\n... (Log truncated)" : message;
    const payload = { embeds: [{ title: title, description: safeMessage, color: color, footer: { text: "WinBorg Manager" }, timestamp: new Date().toISOString() }] };
    try { await fetch(notificationConfig.discordWebhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); } catch (e) {}
}

async function sendEmail(title, message, isSuccess) {
    if (!nodemailer) return;
    if (!notificationConfig.emailEnabled || !notificationConfig.smtpHost) return;
    const pass = getDecryptedPassword('smtp_password');
    if (!pass) return;
    try {
        let transporter = nodemailer.createTransport({
            host: notificationConfig.smtpHost,
            port: notificationConfig.smtpPort,
            secure: notificationConfig.smtpPort === 465,
            auth: { user: notificationConfig.smtpUser, pass: pass },
        });
        await transporter.sendMail({
            from: notificationConfig.smtpFrom,
            to: notificationConfig.smtpTo,
            subject: `[WinBorg] ${title}`,
            text: message,
            html: `<div style="font-family: sans-serif;"><h2 style="color: ${isSuccess ? '#16a34a' : '#dc2626'}">${title}</h2><div style="background: #f4f4f5; padding: 15px; border-radius: 5px; font-family: monospace; white-space: pre-wrap;">${message}</div><hr><small>Sent by WinBorg Manager</small></div>`
        });
    } catch (e) {}
}

async function dispatchNotifications(jobName, success, details) {
    if (success && notificationConfig.notifyOnSuccess === false) return;
    if (!success && notificationConfig.notifyOnError === false) return;
    const status = success ? "SUCCESS" : "FAILED";
    const title = `Backup ${status}: ${jobName}`;
    let message = success ? `The backup job '${jobName}' completed successfully.` : `The backup job '${jobName}' encountered errors.`;
    if (details) message += `\n\n--- LOG OUTPUT ---\n${details}`;
    sendDiscordWebhook(title, message, success);
    sendEmail(title, message, success);
}

function updatePowerBlocker() {
    const isBusy = activeProcesses.size > 0 || activeMounts.size > 0;
    if (isBusy && !powerBlockerId) {
        powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    } else if (!isBusy && powerBlockerId !== null) {
        powerSaveBlocker.stop(powerBlockerId);
        powerBlockerId = null;
    }
    updateTrayMenu();
}

// ... [Tray creation remains same] ...
function createTray() {
    const iconPath = getIconPath();
    if (!iconPath) return; 
    try {
        const image = nativeImage.createFromPath(iconPath);
        if (image.isEmpty()) return;
        const trayIcon = image.resize({ width: 16, height: 16 });
        tray = new Tray(trayIcon);
        tray.setToolTip('WinBorg Manager');
        updateTrayMenu();
        tray.on('double-click', () => {
            if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
        });
    } catch (e) {}
}

function updateTrayMenu() {
    if (!tray) return;
    const template = [
        { label: 'WinBorg Manager', enabled: false },
        { label: activeProcesses.size > 0 ? `Running: ${activeProcesses.size} Tasks` : 'Status: Idle', enabled: false },
        { type: 'separator' },
        { label: 'Open Dashboard', click: () => mainWindow.show() },
        { type: 'separator' }
    ];
    if (scheduledJobs.length > 0) {
        template.push({ label: 'Run Backup Job', enabled: false });
        scheduledJobs.forEach(job => {
            template.push({ label: `▶ ${job.name}`, click: () => executeBackgroundJob(job) });
        });
        template.push({ type: 'separator' });
    }
    if (activeMounts.size > 0) {
        template.push({ label: 'Active Mounts', enabled: false });
        template.push({
            label: 'Stop All Mounts',
            click: () => {
                activeMounts.forEach((proc, id) => {
                    stopTrackedProcessEntry(proc);
                    activeMounts.delete(id);
                });
                updatePowerBlocker();
                if(mainWindow) mainWindow.webContents.send('mount-exited', { mountId: 'all', code: 0 });
            }
        });
        template.push({ type: 'separator' });
    }
    template.push({ label: 'Check for Updates', click: () => checkForUpdates(true) });
    template.push({ type: 'separator' });
    template.push({ label: 'Quit', click: () => { isQuitting = true; app.quit(); }});
    const contextMenu = Menu.buildFromTemplate(template);
    tray.setContextMenu(contextMenu);
}

function stopScheduledJobsOutsideWindow(now) {
    const settings = dbCache.settings || {};
    if (settings.scheduleEnabled !== true || settings.scheduleStrict !== true) return;
    if (isWithinActiveScheduleWindow(now, settings)) return;

    for (const [jobId, info] of activeScheduledJobCommands.entries()) {
        const child = activeProcesses.get(info.commandId);
        if (!child) {
            activeScheduledJobCommands.delete(jobId);
            continue;
        }

        console.log(`[Scheduler] Stopping job ${info.jobName} because active hours ended.`);
        killChildProcess(child);
        activeProcesses.delete(info.commandId);
        activeScheduledJobCommands.delete(jobId);
        updatePowerBlocker();

        new Notification({
            title: 'Backup Stopped',
            body: `Job '${info.jobName}' stopped because active hours ended.`,
            icon: getIconPath() || undefined
        }).show();

        safeSendToRenderer('activity-log', {
            title: 'Scheduled Backup Stopped',
            detail: `${info.jobName} was stopped because the active hours window ended.`,
            status: 'warning'
        });
    }
}

function runSchedulerTick({ allowCatchUp = true } = {}) {
    const now = new Date();
    stopScheduledJobsOutsideWindow(now);

    scheduledJobs.forEach(job => {
        if (!job.scheduleEnabled) return;

        const lastKey = lastSchedulerTriggerKeyByJob.get(job.id);
        const decision = shouldTriggerScheduledJob(job, now, lastKey, {
            allowCatchUp,
            lastRunAt: job.lastRun,
            scheduleWindow: dbCache.settings || {}
        });

        if (decision.shouldTrigger) {
            lastSchedulerTriggerKeyByJob.set(job.id, decision.triggerKey);
            executeBackgroundJob(job);
        }
    });
}

function startScheduler() {
    if (schedulerInterval) clearInterval(schedulerInterval);
    runSchedulerTick({ allowCatchUp: true });
    schedulerInterval = setInterval(() => {
        runSchedulerTick({ allowCatchUp: true });
    }, 60000);
    try { schedulerInterval.unref && schedulerInterval.unref(); } catch (e) {}
}

async function executeBackgroundJob(job) {
    if (!tryStartJob(job.id, runningBackgroundJobIds)) {
        console.log(`[Scheduler] Job already running, skipping: ${job.name}`);
        return { success: false, skipped: true, reason: 'already-running' };
    }

    console.log(`[Scheduler] Triggering Job: ${job.name}`);

    let overallSuccess = false;

    try {

    // --- SMART CHECKS ---
    const settings = dbCache.settings || {};
    
    // 1. Power Source Check
    if (settings.stopOnBattery !== false) {
        if (powerMonitor.isOnBatteryPower()) {
            console.log(`[Scheduler] Skipped job ${job.name} because device is on battery.`);
            new Notification({ 
                title: 'Backup Skipped', 
                body: `Job '${job.name}' put on hold (On Battery).`,
                silent: true 
            }).show();
            return { success: false, skipped: true, reason: 'battery' };
        }
    }

    // 2. Connectivity Check
    if (settings.stopOnLowSignal === true) {
        if (!net.online) {
             console.log(`[Scheduler] Skipped job ${job.name} because device is offline.`);
             // Silent skip, no notification needed for offline usually
             return { success: false, skipped: true, reason: 'offline' };
        }
    }

    const repo = availableRepos.find(r => r.id === job.repoId);
    if (!repo) {
        return { success: false, error: 'repo-not-found' };
    }

    // Provide a stable, renderer-visible id so scheduled jobs can be surfaced (ETA/status)
    // and cancelled through the existing borg-stop pathway.
    const commandId = `job-${job.id}-${Date.now()}`;
    activeScheduledJobCommands.set(job.id, {
        commandId,
        jobName: job.name,
        repoId: repo.id,
    });

    new Notification({ 
        title: 'Backup Started', 
        body: `Job: ${job.name}`,
        icon: getIconPath() || undefined
    }).show();
    safeSendToRenderer('job-started', { jobId: job.id, repoId: repo.id, commandId });

    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10);
    const timeStr = now.toTimeString().slice(0, 5).replace(':', '');
    const archiveName = `${job.archivePrefix}-${dateStr}-${timeStr}`;
    
    // Use DB setting or default
    const useWsl = dbCache.settings.useWsl !== false;
    
    const rawSources = Array.isArray(job.sourcePaths) && job.sourcePaths.length ? job.sourcePaths : [job.sourcePath];
    const cleanedSources = rawSources
        .filter(Boolean)
        .map(p => String(p).trim())
        .filter(Boolean);

    if (cleanedSources.length === 0) {
        console.log(`[Scheduler] Skipped job ${job.name} because no source paths are configured.`);
        new Notification({
            title: 'Backup Failed',
            body: `Job '${job.name}' has no source paths configured.`,
            icon: getIconPath() || undefined
        }).show();
        safeSendToRenderer('job-complete', { jobId: job.id, repoId: repo.id, commandId, success: false });
        return { success: false, error: 'no-source-paths' };
    }

    const sourcePathsForCreate = useWsl
        ? cleanedSources.map((p) => {
            if (/^[a-zA-Z]:[\\/]/.test(p)) {
                const drive = p.charAt(0).toLowerCase();
                const rest = p.slice(3).replace(/\\/g, '/');
                return `/mnt/${drive}/${rest}`;
            }
            return p.replace(/\\/g, '/');
        })
        : cleanedSources;

    const excludeArgs = [];
    if (Array.isArray(job.excludePatterns) && job.excludePatterns.length) {
        for (let pattern of job.excludePatterns) {
            if (!pattern) continue;
            pattern = String(pattern).trim();
            if (!pattern) continue;

            if (useWsl) {
                // Best-effort conversion for users who paste Windows paths.
                if (/^[a-zA-Z]:[\\/]/.test(pattern)) {
                    const drive = pattern.charAt(0).toLowerCase();
                    const rest = pattern.slice(3).replace(/\\/g, '/');
                    pattern = `/mnt/${drive}/${rest}`;
                } else {
                    pattern = pattern.replace(/\\/g, '/');
                }
            }

            excludeArgs.push('--exclude', pattern);
        }
    }

    let createArgs = ['create', '--stats', ...excludeArgs, `${repo.url}::${archiveName}`, ...sourcePathsForCreate];

    // Common options (e.g. custom borg path on the remote)
    if (repo.remotePath && repo.remotePath !== 'borg') {
        createArgs = ['--remote-path', repo.remotePath, ...createArgs];
    }

    // Command-specific options must come AFTER the subcommand.
    // (Putting --compression before 'create' makes borg interpret the codec name as the command.)
    if (job.compression && job.compression !== 'auto') {
        const idx = createArgs.indexOf('create');
        const insertAt = idx >= 0 ? idx + 1 : 0;
        createArgs.splice(insertAt, 0, '--compression', job.compression);
    }

    // Prefer a distro that actually has borg installed (Ubuntu/Debian)
    let detectedDistro = null;
    if (useWsl) {
        try {
            detectedDistro = await getPreferredWslDistro();
        } catch (e) {
            detectedDistro = null;
        }
    }

    let createResult;
    try {
        createResult = await runBorgInternal(createArgs, {
            repo,
            repoId: repo.id,
            useWsl,
            wslDistro: detectedDistro,
            jobName: job.name,
            commandId,
        });
    } catch (e) {
        throw e;
    }
    
    if (createResult.success) {
        let pruneSummary = '';
        if (job.pruneEnabled) {
            let pruneArgs = ['prune', '-v', '--list', repo.url];
            if (job.keepDaily) pruneArgs.push('--keep-daily', job.keepDaily.toString());
            if (job.keepWeekly) pruneArgs.push('--keep-weekly', job.keepWeekly.toString());
            if (job.keepMonthly) pruneArgs.push('--keep-monthly', job.keepMonthly.toString());
            if (job.keepYearly) pruneArgs.push('--keep-yearly', job.keepYearly.toString());

            if (repo.remotePath && repo.remotePath !== 'borg') {
                pruneArgs = ['--remote-path', repo.remotePath, ...pruneArgs];
            }
            
            const pruneResult = await runBorgInternal(pruneArgs, {
                repo,
                repoId: repo.id,
                useWsl,
                wslDistro: detectedDistro,
                jobName: job.name + " (Prune)",
                commandId,
            });
            pruneSummary = pruneResult.success ? "\nPrune: Success" : "\nPrune: Failed";
        }
        
        new Notification({ 
            title: 'Backup Success', 
            body: `Job '${job.name}' finished.`,
            icon: getIconPath() || undefined
        }).show();
        dispatchNotifications(job.name, true, `Archive created: ${archiveName}${pruneSummary}\n\n${getLastLines(createResult.output, 10)}`);
        safeSendToRenderer('job-complete', { jobId: job.id, repoId: repo.id, commandId, success: true });
        overallSuccess = true;
        
    } else {
        new Notification({ 
            title: 'Backup Failed', 
            body: `Job '${job.name}' failed. Check logs.`,
            icon: getIconPath() || undefined
        }).show();
        const logSnippet = getLastLines(createResult.output, 25);
        dispatchNotifications(job.name, false, `The Borg command exited with a non-zero status code.\n\nError Log:\n${logSnippet}`);
        safeSendToRenderer('job-complete', { jobId: job.id, repoId: repo.id, commandId, success: false });
    }

    return { success: overallSuccess };

    } finally {
        activeScheduledJobCommands.delete(job.id);
        finishJob(job.id, runningBackgroundJobIds);
    }
}

async function executeScheduledJobById(jobId) {
    if (!jobId) return { success: false, error: 'missing-job-id' };

    const job = scheduledJobs.find((candidate) => candidate && candidate.id === jobId);
    if (!job) {
        console.warn(`[Scheduler] Scheduled task requested unknown job: ${jobId}`);
        return { success: false, error: 'job-not-found' };
    }

    return executeBackgroundJob(job);
}

function getLastLines(text, count) {
    if (!text) return "";
    const lines = text.split('\n');
    return lines.slice(-count).join('\n');
}

function extractBorgErrorSummary(output) {
    try {
        if (!output) return '';
        const lines = String(output).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        // Prefer common borg error patterns.
        const candidates = lines.filter(l =>
            /^borg\b/i.test(l) ||
            /\bERROR\b/i.test(l) ||
            /Permission denied/i.test(l) ||
            /Repository .* not found/i.test(l) ||
            /Connection (refused|timed out)/i.test(l) ||
            /No such file/i.test(l) ||
            /not found/i.test(l)
        );
        return (candidates[0] || lines[lines.length - 1] || '').slice(0, 240);
    } catch {
        return '';
    }
}

// Output attached to an activity entry is persisted in data.json, so cap it.
// Keep the tail: that is where borg puts the summary and the last warnings.
// Mirrors truncateActivityOutput() in src/utils/formatters.ts.
const MAX_ACTIVITY_OUTPUT_CHARS = 10000;

function truncateActivityOutput(text, maxChars = MAX_ACTIVITY_OUTPUT_CHARS) {
    if (!text) return '';
    const str = String(text).replace(/\r\n?/g, '\n');
    if (str.length <= maxChars) return str;
    const dropped = str.length - maxChars;
    return `[... ${dropped} earlier characters omitted ...]\n${str.slice(-maxChars)}`;
}

function runBorgInternal(args, { repo, repoId, useWsl, wslDistro, jobName, commandId } = {}) {
    const queueKey = inferBorgQueueKey(args, repoId) || (repo && repo.url) || 'global';
    return enqueueBorgByKey(queueKey, () => new Promise((resolve) => {
        const internalId = commandId || `bg-${Date.now()}`;
        activeProcesses.set(internalId, { kill: () => {} });
        updatePowerBlocker();

        let bin = 'borg';
        let finalArgs = args;
        const disableHostCheck = !!(repo && repo.trustHost);
        let sshCmd = 'ssh -o BatchMode=yes';
        if (disableHostCheck) {
            sshCmd += ' -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null';
        }

        const envVars = {
            BORG_UNKNOWN_UNENCRYPTED_REPO_ACCESS_IS_OK: 'yes',
            BORG_RELOCATED_REPO_ACCESS_IS_OK: 'yes',
            BORG_DISPLAY_PASSPHRASE: 'no',
            BORG_LOCK_WAIT: '30',
            BORG_RSH: sshCmd
        };

        const secret = getDecryptedPassword(repoId);
        if (secret) envVars.BORG_PASSPHRASE = secret;

        if (useWsl) {
            bin = 'wsl';

            // Export vars into WSL. /u = pass to WSL only (no path translation needed).
            const keys = ['BORG_RSH/u', 'BORG_LOCK_WAIT/u'];
            if (secret) keys.push('BORG_PASSPHRASE/u');
            envVars.WSLENV = process.env.WSLENV
                ? `${process.env.WSLENV}:${keys.join(':')}`
                : keys.join(':');

            const wslBaseArgs = [];
            if (wslDistro) {
                wslBaseArgs.push('-d', wslDistro);
            }

            // Use a stable path for borg inside WSL (PATH can differ across distros).
            finalArgs = [...wslBaseArgs, '--exec', '/usr/bin/borg', ...args];
        }

        const child = spawn(bin, finalArgs, { env: { ...process.env, ...envVars } });
        registerManagedChild({
            map: activeProcesses,
            id: internalId,
            child,
            kind: 'process'
        });

        let output = '';
        child.stdout.on('data', d => output += d);
        child.stderr.on('data', d => output += d);

        child.once('close', (code) => {
            const isWarning = code === 1;
            const success = code === 0 || isWarning;
            const summary = extractBorgErrorSummary(output);
            safeSendToRenderer('activity-log', {
                title: success
                    ? (isWarning ? 'Scheduled Backup Warning' : 'Scheduled Backup Success')
                    : 'Scheduled Backup Failed',
                detail: summary ? `${jobName} - Code ${code}: ${summary}` : `${jobName} - Code ${code}`,
                status: success ? (isWarning ? 'warning' : 'success') : 'error',
                cmd: truncateActivityOutput(output)
            });
            resolve({ success, output: output });
        });
    }));
}

// --- UPDATER LOGIC ---
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;
// autoUpdater.logger = require("electron-log");
// autoUpdater.logger.transports.file.level = "info";

let isManualCheck = false;
let isDownloading = false;

autoUpdater.on('update-available', (info) => {
    if (mainWindow) mainWindow.webContents.send('update-available', info);

    // Trigger Rules are global: if enabled, notify via the channels the user has enabled.
    if (notificationConfig.notifyOnUpdate) {
        new Notification({
            title: 'Update available',
            body: `A new version (${info.version}) is available for download.`,
            icon: getIconPath() || undefined
        }).show();

        if (notificationConfig.discordEnabled && notificationConfig.discordWebhook) {
            sendDiscordWebhook('Update available', `A new version (${info.version}) is available for download.`, true);
        }

        if (notificationConfig.emailEnabled && notificationConfig.smtpHost) {
            sendEmail('Update available', `A new version (${info.version}) is available for download.`, true);
        }
    }

    isManualCheck = false; 
});

autoUpdater.on('update-not-available', (info) => {
    if (mainWindow && isManualCheck) {
        dialog.showMessageBox(mainWindow, { type: 'info', title: 'No Updates', message: 'You are using the latest version.', detail: `Version: ${info.version}` });
    }
    isManualCheck = false;
});

autoUpdater.on('error', (err) => {
    if (mainWindow && isManualCheck) {
         dialog.showMessageBox(mainWindow, { type: 'error', title: 'Update Check Failed', message: err.message });
    }
    console.error("[AutoUpdater] Error:", err);
    
    // Only show error on frontend if manually checked or downloading
    if (mainWindow && (isManualCheck || isDownloading)) {
        mainWindow.webContents.send('update-error', err.message);
    }
    isManualCheck = false;
    isDownloading = false; 
});

autoUpdater.on('download-progress', (progressObj) => {
    if (mainWindow) mainWindow.webContents.send('download-progress', progressObj);
});

autoUpdater.on('update-downloaded', (info) => {
    isDownloading = false;
    if (mainWindow) mainWindow.webContents.send('update-downloaded', info);
});


// Start update download when requested
ipcMain.on('download-update', () => {
    isDownloading = true;
    autoUpdater.downloadUpdate();
});

// Install update when requested (this will quit the app)
ipcMain.on('install-update', () => {
    autoUpdater.quitAndInstall();
});

async function checkForUpdates(manual = false) {
    isManualCheck = manual;
    try {
        await autoUpdater.checkForUpdates();
    } catch (e) {
        // Errors usually handled by 'error' event, but just in case sync throw.
        console.error("Check for updates threw:", e);
    }
}

// Function that handles cleanup before app quit
function cleanupAndQuit() {
    if (schedulerInterval) clearInterval(schedulerInterval);
    
    // Kill active mounts
    activeMounts.forEach((proc) => {
        stopTrackedProcessEntry(proc);
    });
    activeMounts.clear();

    // Kill active background processes
    activeProcesses.forEach((proc) => {
        stopTrackedProcessEntry(proc);
    });
    activeProcesses.clear();

    app.quit();
}

app.whenReady().then(() => {
    // --- CONTENT SECURITY POLICY ---
    const { session } = require('electron');
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        const csp = isDev
            ? "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.tailwindcss.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' ws://localhost:* http://localhost:*"
            : "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'";
        callback({
            responseHeaders: {
                ...details.responseHeaders,
                'Content-Security-Policy': [csp]
            }
        });
    });

    const scheduledJobId = getScheduledJobIdFromArgv(process.argv);
    const shouldStartMinimized = process.argv.includes('--hidden');

    if (scheduledJobId) {
        executeScheduledJobById(scheduledJobId)
            .catch((error) => {
                console.error('[Scheduler] Scheduled task launch failed', error);
            })
            .finally(() => {
                cleanupAndQuit();
            });
        return;
    }

    createWindow(shouldStartMinimized);
    createTray();
    startScheduler();
    syncWindowsTaskSchedulerJobs([], scheduledJobs).catch((error) => {
        console.warn('[TaskScheduler] Startup reconciliation failed', error);
    });
    powerMonitor.on('resume', () => {
        runSchedulerTick({ allowCatchUp: true });
    });
    if (shouldStartMinimized) {
        new Notification({ 
            title: 'WinBorg Started', 
            body: 'Application is running minimized in the system tray.',
            icon: getIconPath() || undefined
        }).show();
    }
    // Avoid auto-updater network checks during deterministic Playwright runs.
    if (!isTestMode) {
        setTimeout(() => checkForUpdates(false), 3000);
    }
});

app.on('before-quit', () => {
    isQuitting = true;
    // Flush any pending debounced persistence writes so we never lose data on quit.
    if (_persistDbTimer) {
        clearTimeout(_persistDbTimer);
        _persistDbTimer = null;
        persistDb();
    }
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !closeToTray) cleanupAndQuit(); });

// --- IPC HANDLERS FOR PERSISTENCE ---

ipcMain.handle('get-db', () => dbCache);

// Debounce persistence writes to avoid excessive disk I/O during rapid state updates.
let _persistDbTimer = null;
function debouncedPersistDb(delayMs = 2000) {
    if (_persistDbTimer) clearTimeout(_persistDbTimer);
    _persistDbTimer = setTimeout(() => {
        _persistDbTimer = null;
        persistDb();
    }, delayMs);
}

ipcMain.handle('save-db', (event, partialData) => {
    // Input validation: partialData must be a plain object
    if (!partialData || typeof partialData !== 'object' || Array.isArray(partialData)) {
        console.warn('[save-db] Invalid payload, ignoring.');
        return false;
    }

    // Only allow known top-level keys
    const allowedKeys = new Set(['repos', 'jobs', 'archives', 'activityLogs', 'connections', 'settings']);
    for (const key of Object.keys(partialData)) {
        if (!allowedKeys.has(key)) {
            delete partialData[key];
        }
    }

    // Merge new data into cache (shallow) + deep merge settings to avoid dropping unknown keys.
    const next = { ...dbCache, ...partialData };
    if (partialData.settings && typeof partialData.settings === 'object') {
        next.settings = { ...(dbCache.settings || {}), ...partialData.settings };
    }
    dbCache = next;
    
    // Sync critical variables for main process usage
    if (partialData.settings) {
        if (partialData.settings.closeToTray !== undefined) closeToTray = partialData.settings.closeToTray;
    }
    if (partialData.repos) availableRepos = partialData.repos;
    if (partialData.jobs) scheduledJobs = partialData.jobs;
    
    debouncedPersistDb();
    updateTrayMenu();
    return true;
});

ipcMain.handle('export-app-data', async (event, { includeSecrets } = { includeSecrets: false }) => {
    if (!mainWindow) return { canceled: true };

    const now = new Date();
    const date = now.toISOString().slice(0, 10);
    const defaultFileName = `WinBorg-backup-${date}.json`;
    const defaultPath = path.join(app.getPath('downloads'), defaultFileName);

    const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Export WinBorg Settings',
        defaultPath,
        filters: [{ name: 'WinBorg Backup', extensions: ['json'] }]
    });

    if (result.canceled || !result.filePath) return { canceled: true };

    const payload = {
        schema: 'winborg-backup',
        schemaVersion: 1,
        exportedAt: now.toISOString(),
        appVersion: (typeof app.getVersion === 'function') ? app.getVersion() : null,
        data: {
            db: dbCache,
            notifications: notificationConfig
        },
        ...(includeSecrets ? { secrets: secretsCache } : {})
    };

    fs.writeFileSync(result.filePath, JSON.stringify(payload, null, 2), 'utf8');
    return { canceled: false, filePath: result.filePath, includedSecrets: !!includeSecrets };
});

ipcMain.handle('import-app-data', async (event, { includeSecrets } = { includeSecrets: false }) => {
    if (!mainWindow) return { canceled: true };

    const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Import WinBorg Settings',
        properties: ['openFile'],
        filters: [{ name: 'WinBorg Backup', extensions: ['json'] }]
    });

    if (result.canceled || !result.filePaths?.[0]) return { canceled: true };

    const selectedPath = result.filePaths[0];
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(selectedPath, 'utf8'));
    } catch (e) {
        return { canceled: false, ok: false, error: 'Invalid JSON backup file.' };
    }

    const importedDb = parsed?.data?.db;
    const importedNotifications = parsed?.data?.notifications;
    const importedSecrets = parsed?.secrets;

    if (!importedDb || typeof importedDb !== 'object') {
        return { canceled: false, ok: false, error: 'Backup file is missing data.db.' };
    }
    if (!importedNotifications || typeof importedNotifications !== 'object') {
        return { canceled: false, ok: false, error: 'Backup file is missing data.notifications.' };
    }

    // Apply with sane fallbacks to avoid breaking on older exports
    const fallbackSettings = {
        useWsl: true,
        borgPath: 'borg',
        disableHostCheck: false,
        closeToTray: false,
        startWithWindows: false,
        startMinimized: false,
        limitBandwidth: false,
        bandwidthLimit: 1000,
        stopOnBattery: true,
        stopOnLowSignal: false,
        scheduleEnabled: false,
        scheduleStart: '02:00',
        scheduleEnd: '06:00',
        scheduleStrict: false
    };

    const previousJobs = Array.isArray(dbCache.jobs) ? dbCache.jobs : [];

    dbCache = normalizeDbCache({
        ...dbCache,
        ...importedDb,
        repos: Array.isArray(importedDb.repos) ? importedDb.repos : [],
        jobs: Array.isArray(importedDb.jobs) ? importedDb.jobs : [],
        connections: Array.isArray(importedDb.connections) ? importedDb.connections : [],
        settings: { ...fallbackSettings, ...(importedDb.settings || {}) }
    });

    notificationConfig = { ...notificationConfig, ...importedNotifications };

    if (includeSecrets && importedSecrets && typeof importedSecrets === 'object') {
        secretsCache = importedSecrets;
    }

    persistDb();
    persistNotifications();
    if (includeSecrets && importedSecrets) persistSecrets();

    const taskSyncResult = await syncWindowsTaskSchedulerJobs(previousJobs, dbCache.jobs || []);
    if (!taskSyncResult.success) {
        console.warn('[TaskScheduler] Import sync failed:', taskSyncResult.error);
    }

    syncRuntimeStateFromDb();

    if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('app-data-imported');
    }

    return {
        canceled: false,
        ok: true,
        imported: {
            repos: Array.isArray(dbCache.repos) ? dbCache.repos.length : 0,
            jobs: Array.isArray(dbCache.jobs) ? dbCache.jobs.length : 0,
            secrets: !!(includeSecrets && importedSecrets)
        }
    };
});

// Original legacy handler kept for compatibility during migration, mapped to save-db logic essentially
ipcMain.on('set-close-behavior', (event, shouldCloseToTray) => {
    closeToTray = shouldCloseToTray;
    dbCache.settings.closeToTray = shouldCloseToTray;
    persistDb();
});

ipcMain.on('sync-scheduler-data', (event, { jobs, repos }) => {
    // This is called by frontend, we just update memory and db
    scheduledJobs = jobs;
    availableRepos = repos;
    dbCache.jobs = jobs;
    dbCache.repos = repos;
    persistDb();
    updateTrayMenu();
});

ipcMain.handle('sync-job-schedules', async (event, { previousJobs, nextJobs }) => {
    return await syncWindowsTaskSchedulerJobs(previousJobs, nextJobs);
});

ipcMain.handle('get-job-schedule-statuses', async (event, { jobs }) => {
    return await windowsTaskScheduler.getJobStatuses(jobs);
});

// --- IPC HANDLERS ---
ipcMain.on('settings:toggleAutoStart', (event, enable) => {
    dbCache.settings.startWithWindows = enable;
    persistDb();
    applyAutoStartSettings();
});

ipcMain.on('settings:getAutoStartStatus', (event) => {
    event.returnValue = dbCache.settings.startWithWindows;
});

// ... [Existing IPCs for windows/updates/borg command] ...
ipcMain.handle('check-for-updates', async () => await checkForUpdates(true));
ipcMain.on('window-minimize', () => { if (mainWindow) mainWindow.minimize(); });
ipcMain.on('window-maximize', () => { if (mainWindow) { mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize(); }});
ipcMain.on('window-close', () => { if (mainWindow) mainWindow.close(); });
ipcMain.on('set-progress', (event, progress) => { if (mainWindow) mainWindow.setProgressBar(progress); });
ipcMain.on('open-path', (event, pathString) => {
    if (pathString.startsWith('/') || pathString.startsWith('\\\\wsl')) {
        let linuxPath = pathString;
        if (pathString.startsWith('\\\\')) { shell.openPath(pathString).catch(err => console.error(err)); return; }
        const cmd = `wsl --exec explorer.exe "${linuxPath}"`;
        exec(cmd, (err) => { if (err) console.error(err); });
    } else { shell.openPath(pathString).catch(err => console.error(err)); }
});

// Notifications
ipcMain.handle('get-notification-config', () => ({
    notifyOnSuccess: notificationConfig.notifyOnSuccess,
    notifyOnError: notificationConfig.notifyOnError,
    notifyOnUpdate: notificationConfig.notifyOnUpdate,
    discordEnabled: notificationConfig.discordEnabled,
    discordWebhook: notificationConfig.discordWebhook,
    emailEnabled: notificationConfig.emailEnabled,
    smtpHost: notificationConfig.smtpHost,
    smtpPort: notificationConfig.smtpPort,
    smtpUser: notificationConfig.smtpUser,
    smtpFrom: notificationConfig.smtpFrom,
    smtpTo: notificationConfig.smtpTo,
    hasSmtpPass: !!getDecryptedPassword('smtp_password')
}));

ipcMain.handle('save-notification-config', async (event, config) => {
    const { smtpPass, ...rest } = config;
    notificationConfig = { ...notificationConfig, ...rest };
    persistNotifications();
    if (smtpPass) {
         if (safeStorage.isEncryptionAvailable()) {
            const buffer = safeStorage.encryptString(smtpPass);
            secretsCache['smtp_password'] = buffer.toString('hex');
            persistSecrets();
        }
    }
    return true;
});

ipcMain.handle('test-notification', async (event, type) => {
    if (type === 'discord') await sendDiscordWebhook("Test Notification", "This is a test.", true);
    else if (type === 'email') await sendEmail("Test Notification", "This is a test.", true);
    return true;
});

// Borg Commands
ipcMain.handle('save-secret', async (event, { repoId, passphrase }) => {
    if (safeStorage.isEncryptionAvailable()) {
        const buffer = safeStorage.encryptString(passphrase);
        secretsCache[repoId] = buffer.toString('hex');
        persistSecrets();
        return true;
    }
    return false;
});
ipcMain.handle('delete-secret', async (event, { repoId }) => {
    if (secretsCache[repoId]) { delete secretsCache[repoId]; persistSecrets(); }
    return true;
});
ipcMain.handle('has-secret', async (event, { repoId }) => ({ hasSecret: !!secretsCache[repoId] }));
ipcMain.handle('get-downloads-path', () => app.getPath('downloads'));
ipcMain.handle('create-directory', async (event, dirPath) => {
    try { if (!fs.existsSync(dirPath)){ fs.mkdirSync(dirPath, { recursive: true }); } return true; } catch (e) { return false; }
});
ipcMain.handle('select-directory', async () => {
    if (!mainWindow) return { canceled: true };
    return await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
});

ipcMain.handle('borg-spawn', async (event, { args, commandId, useWsl, executablePath, envVars, forceBinary, repoId, cwd, wslUser }) => {
    args = Array.isArray(args) ? [...args] : [];

    const queueKey = inferBorgQueueKey(args, repoId);
    if (borgQueueByKey.has(queueKey)) {
        safeSendToRenderer('terminal-log', {
            id: commandId,
            text: `[WinBorg] Another operation is already running for this repository. Waiting...\n`
        });
    }

    return enqueueBorgByKey(queueKey, async () => {
        // WINBORG: Inject bandwidth limit if necessary
        if (dbCache.settings.limitBandwidth && dbCache.settings.bandwidthLimit > 0) {
            let repoArg = '';
            // Find the argument that specifies the repository
            for (const arg of args) {
                if (typeof arg !== 'string') continue;
                if (arg.includes('::') || arg.includes('@') || arg.startsWith('ssh://')) {
                    repoArg = arg;
                    break;
                }
            }
            // Fallback for commands like 'prune' where the repo is the last arg
            if (!repoArg && args.length > 0) {
                const lastArg = args[args.length - 1];
                if (typeof lastArg === 'string' && !lastArg.startsWith('-')) { // Simple check to avoid flags
                    repoArg = lastArg;
                }
            }

            // Check if the repo path is remote
            const isRemote = repoArg.includes('@') || repoArg.startsWith('ssh://');
            if (isRemote) {
                const limit = dbCache.settings.bandwidthLimit.toString();
                // Inject the flag. Right after the subcommand is usually safe.
                if (args.length > 1) {
                    args.splice(1, 0, '--remote-ratelimit', limit);
                } else {
                    args.push('--remote-ratelimit', limit);
                }
                console.log(`[WinBorg] Bandwidth limit of ${limit} KB/s applied for remote operation.`);
            }
        }

        // Resolve distro outside of the Promise executor to allow await
        let detectedDistro = null;
        if (useWsl) {
            detectedDistro = await getPreferredWslDistro();
        }

        return new Promise((resolve) => {
            let bin = forceBinary || executablePath || 'borg';
            let finalArgs = args;
            let spawnEnv = { ...process.env, ...envVars };
            if (repoId) {
                const secret = getDecryptedPassword(repoId);
                if (secret) {
                    spawnEnv.BORG_PASSPHRASE = secret;
                    if (useWsl) {
                        if (spawnEnv.WSLENV) {
                            // Ensure we append with the /u flag (Win32 -> WSL)
                            spawnEnv.WSLENV = spawnEnv.WSLENV + ':BORG_PASSPHRASE/u';
                        } else {
                            spawnEnv.WSLENV = 'BORG_PASSPHRASE/u';
                        }
                    }
                }
            }
            if (useWsl) {
                bin = 'wsl';

                const linuxCmd = forceBinary || (executablePath === 'borg' ? '/usr/bin/borg' : executablePath) || '/usr/bin/borg';
                let execArgs = [];

                // Target specific distro if we found one (Ubuntu/Debian) to avoid running in Docker/Default
                if (detectedDistro) {
                    execArgs.push('-d', detectedDistro);
                }

                if (wslUser) execArgs = [...execArgs, '-u', wslUser];
                execArgs = [...execArgs, '--exec', linuxCmd, ...args];
                finalArgs = execArgs;
            }
            console.log(`[Spawn] ${bin} ${finalArgs.join(' ')} (ID: ${commandId})`);
            const child = spawn(bin, finalArgs, { env: spawnEnv, cwd: cwd || undefined });

            // Buffer for incomplete stderr lines. Borg --progress uses \r-terminated lines;
            // we split on both \r and \n so each frame is processed independently.
            let stderrBuf = '';
            // Matches a borg create --progress line: SIZE O SIZE SIZE NFILES TYPE PATH
            // e.g. "  1.20 kB O   1.20 kB   1.20 kB      1 A /home/user/file.txt"
            const BORG_PROGRESS_RE = /^[\s]*[\d.,]+\s+[A-Za-z]+\s+O\s+[\d.,]+\s+[A-Za-z]+\s+[\d.,]+\s+[A-Za-z]+\s+(\d+)\s+([A-Z?-])\s+(.+)$/;

            const handleStderr = (data) => {
                const text = data.toString();
                safeSendToRenderer('terminal-log', { id: commandId, text });

                stderrBuf += text;
                const segs = stderrBuf.split(/[\r\n]/);
                stderrBuf = segs.pop() ?? '';
                for (const seg of segs) {
                    const m = seg.match(BORG_PROGRESS_RE);
                    // path '-' means borg has no current file (initialising); skip it
                    if (m && m[3] && m[3].trim() !== '-') {
                        safeSendToRenderer('borg-archive-progress', {
                            id: commandId,
                            path: m[3].trim(),
                            nfiles: parseInt(m[1], 10),
                        });
                    }
                }
            };

            registerManagedChild({
                map: activeProcesses,
                id: commandId,
                child,
                kind: 'process',
                // Stability-first: do not enforce a default timeout here to avoid breaking long backups.
                // Renderer may implement its own deadline logic and call borg-stop.
                onStdout: (data) => safeSendToRenderer('terminal-log', { id: commandId, text: data.toString() }),
                onStderr: handleStderr,
                // Borg exit codes: 0 = success, 1 = warning (e.g. a file vanished or
                // changed while being read), >=2 = error. Treat a warning as success so a
                // benign warning doesn't fail an otherwise-good backup, matching the
                // scheduled-job path (runBorgInternal). This relaxation applies ONLY to real
                // borg invocations: forced helper binaries (ssh/bash/mkdir) keep strict
                // code===0 semantics — e.g. the SSH `test -e lock.roster` lock probe relies
                // on exit 1 meaning "no lock", which must not be read as success.
                onExit: (code) => {
                    const isBorg = !forceBinary || forceBinary === 'borg';
                    // Expose the raw exit code so callers can distinguish a clean success
                    // (0) from a warning (1) — see borgService.runCommand's onResult.
                    resolve({ success: code === 0 || (isBorg && code === 1), code });
                },
                onError: (err) => {
                    safeSendToRenderer('terminal-log', { id: commandId, text: `Error: ${err.message}` });
                    resolve({ success: false, error: err.message, code: null });
                }
            });
        });
    });
});

ipcMain.handle('borg-stop', async (event, { commandId }) => {
    const child = activeProcesses.get(commandId);
    if (child) {
        killChildProcess(child);
        activeProcesses.delete(commandId);
        updatePowerBlocker();
        return { success: true };
    }
    return { success: false };
});

ipcMain.handle('borg-mount', async (event, { args, mountId, useWsl, executablePath, envVars, repoId }) => {
    let bin = executablePath || 'borg';
    let finalArgs = args;
    let spawnEnv = { ...process.env, ...envVars };
    if (repoId) {
        const secret = getDecryptedPassword(repoId);
        if (secret) {
            spawnEnv.BORG_PASSPHRASE = secret;
            if (useWsl) {
                 if (spawnEnv.WSLENV) spawnEnv.WSLENV = spawnEnv.WSLENV + ':BORG_PASSPHRASE/u';
                 else spawnEnv.WSLENV = 'BORG_PASSPHRASE/u';
            }
        }
    }
    if (useWsl) {
        // Pre-flight: ensure mountpoint exists and is writable.
        // Borg fails with "Mountpoint must be a writable directory" if the directory is left behind
        // from a previous mount with wrong permissions (common after unmount/kill).
        const mountPoint = Array.isArray(args) && args.length > 0 ? args[args.length - 1] : null;
        try {
            const prep = await mountPreflight.prepareWslMountpoint(mountPoint);
            if (!prep.ok) {
                return { success: false, error: prep.error };
            }
        } catch (e) {
            return { success: false, error: `Failed to prepare mountpoint ${mountPoint}: ${e.message}` };
        }

        const wslDistroArgs = await mountPreflight.getWslDistroArgs();
        bin = 'wsl';
        finalArgs = [...wslDistroArgs, '--exec', 'borg', ...args];
    }
    const child = spawn(bin, finalArgs, { env: spawnEnv });
    let startupLog = '';
    registerManagedChild({
        map: activeMounts,
        id: mountId,
        child,
        kind: 'mount',
        onStdout: (data) => {
            const t = data.toString();
            startupLog += t;
            safeSendToRenderer('terminal-log', { id: 'mount', text: t });
        },
        onStderr: (data) => {
            const t = data.toString();
            startupLog += t;
            safeSendToRenderer('terminal-log', { id: 'mount', text: t });
        },
        onExit: (code) => {
            const expected = expectedMountExitIds.has(mountId);
            if (expected) expectedMountExitIds.delete(mountId);
            safeSendToRenderer('mount-exited', { mountId, code, expected });
        },
        onError: (err) => safeSendToRenderer('terminal-log', { id: 'mount', text: `Error: ${err.message}` })
    });
    return new Promise((resolve) => {
        let hasExited = false;
        const timeout = setTimeout(() => { if (!hasExited) resolve({ success: true }); }, 2500);
        child.on('close', (code) => {
            hasExited = true;
            clearTimeout(timeout);
            const logLower = (startupLog || '').toLowerCase();
            const looksLikeFuseMissing =
                logLower.includes('no fuse support')
                || logLower.includes('borg mount not available')
                || logLower.includes('borg mount is not available')
                || logLower.includes('pyfuse3')
                || logLower.includes('llfuse');

            if (looksLikeFuseMissing) {
                resolve({ success: false, error: 'FUSE_MISSING' });
                return;
            }

            resolve({ success: false, error: `Exited with code ${code}. Log: ${startupLog}` });
        });
    });
});

ipcMain.handle('borg-unmount', async (event, { mountId, localPath, useWsl, executablePath }) => {
    if (mountId) expectedMountExitIds.add(mountId);
    const child = activeMounts.get(mountId);
    if (child) {
        killChildProcess(child);
        activeMounts.delete(mountId);
        updatePowerBlocker();

        // Best-effort: ask borg to unmount, then remove mountpoint directory.
        try {
            if (useWsl && typeof localPath === 'string' && localPath.startsWith('/')) {
                const detectedDistro = await getPreferredWslDistro();
                const wslDistroArgs = detectedDistro ? ['-d', detectedDistro] : [];
                await spawnCapture('wsl', [...wslDistroArgs, '--exec', 'borg', 'umount', localPath], { timeoutMs: 60000 });
                await spawnCapture(
                    'wsl',
                    [...wslDistroArgs, '-u', 'root', '--exec', 'bash', '-lc', 'rmdir "$1" 2>/dev/null || true', 'winborg', localPath],
                    { timeoutMs: 15000 }
                );
            }
        } catch (e) {
            // Best-effort only
        }

        return { success: true };
    }
    let bin = executablePath || 'borg';
    let args = ['umount', localPath];
    let postCleanup = null;
    if (useWsl) {
        const detectedDistro = await getPreferredWslDistro();
        const wslDistroArgs = detectedDistro ? ['-d', detectedDistro] : [];
        bin = 'wsl';
        args = [...wslDistroArgs, '--exec', 'borg', 'umount', localPath];
        if (typeof localPath === 'string' && localPath.startsWith('/')) {
            postCleanup = async () => {
                await spawnCapture(
                    'wsl',
                    [...wslDistroArgs, '-u', 'root', '--exec', 'bash', '-lc', 'rmdir "$1" 2>/dev/null || true', 'winborg', localPath],
                    { timeoutMs: 15000 }
                );
            };
        }
    }
    return new Promise(resolve => {
        const p = spawn(bin, args);
        registerManagedChild({
            map: activeProcesses,
            id: `unmount-${Date.now()}`,
            child: p,
            kind: 'process',
            timeoutMs: 60000,
            onExit: async (code) => {
                if (code === 0 && postCleanup) {
                    try {
                        await postCleanup();
                    } catch (e) {
                        // Best-effort only
                    }
                }
                resolve({ success: code === 0 });
            },
            onError: () => resolve({ success: false })
        });
    });
});

// --- ONBOARDING & SYSTEM CHECKS ---

ipcMain.handle('system-reboot', systemHandlers.reboot);
ipcMain.handle('system-check-wsl', systemHandlers.checkWsl);
ipcMain.handle('system-install-wsl', systemHandlers.installWsl);
ipcMain.handle('system-install-ubuntu', systemHandlers.installUbuntu);
ipcMain.handle('system-check-borg', systemHandlers.checkBorg);
ipcMain.handle('system-install-borg', systemHandlers.installBorg);
ipcMain.handle('system-fix-wsl-fuse', systemHandlers.fixWslFuse);

ipcMain.handle('ssh-key-manage', async (event, { action, type, privateKey, publicKey }) => {
    // type default = 'ed25519' (could be rsa)
    const keyType = type || 'ed25519'; 
    const keyFile = `~/.ssh/id_${keyType}`;
    const keyFilePub = `${keyFile}.pub`;
    
    // We get the preferred distro so we operate on the same one as Borg
    const targetDistro = await getPreferredWslDistro();
    const wslBaseArgs = targetDistro ? ['-d', targetDistro] : [];
    
    // Helper to run
    const runWsl = (cmd) => {
        return spawnCapture('wsl', [...wslBaseArgs, '--exec', 'bash', '-c', cmd], { timeoutMs: 20000 });
    };

    try {
        if (action === 'check') {
            const res = await runWsl(`test -f ${keyFilePub} && echo "exists"`);
            return { 
                success: true, 
                exists: (res.stdout || '').trim().includes('exists'), 
                path: keyFilePub 
            };
        }

        if (action === 'import') {
            const priv = typeof privateKey === 'string' ? privateKey : '';
            const pub = typeof publicKey === 'string' ? publicKey : '';

            if (!priv.trim()) {
                return { success: false, error: 'Private key is required.' };
            }

            // Ensure ~/.ssh exists and is locked down
            await runWsl('mkdir -p ~/.ssh && chmod 700 ~/.ssh');

            // Write private key with restrictive perms (umask 077)
            await wslWriteFile(wslBaseArgs, keyFile, normalizeSshKey(priv));

            if (pub.trim()) {
                // Public key is not sensitive, but we still keep perms reasonably strict.
                await wslWriteFile(wslBaseArgs, keyFilePub, normalizeSshKey(pub), { restrictPerms: false });
            } else {
                // Derive public key from private key.
                const res = await runWsl(`ssh-keygen -y -f ${keyFile} > ${keyFilePub}`);
                if (res.code !== 0) {
                    return { success: false, error: (res.stderr || res.stdout || '').toString() || 'Failed to derive public key.' };
                }
            }

            // Normalize permissions
            await runWsl(`chmod 600 ${keyFile} || true; chmod 644 ${keyFilePub} || true`);

            return { success: true };
        }
        
        if (action === 'generate') {
            // Ensure .ssh dir exists
            await runWsl('mkdir -p ~/.ssh && chmod 700 ~/.ssh');
            // Remove old if exists (or ssh-keygen fails?) - ssh-keygen fails if file exists without -f?
            // Actually -f overwrites? No, it asks. We should probably only generate if check returns false, or rm first.
            // Let's assume the UI asks for confirmation before "Overwrite/Regenerate".
            // Adding -q (quiet) and -N "" (no passphrase)
            // Use yes | to auto-overwrite if it exists? Or just rm first.
              await runWsl(`rm -f ${keyFile} ${keyFilePub}`);
              const res = await runWsl(`ssh-keygen -t ${keyType} -N "" -f ${keyFile}`);
            
              if (res.code === 0) {
                 return { success: true };
            } else {
                  return { success: false, error: (res.stderr || res.stdout || '').toString() };
            }
        }
        
        if (action === 'read') {
            const res = await runWsl(`cat ${keyFilePub}`);
            if (res.code === 0) {
                return { success: true, key: (res.stdout || '').trim() };
            } else {
                return { success: false, error: "Could not read key file." };
            }
        }
        
        return { success: false, error: "Unknown action" };
        
    } catch (error) {
        console.error("[SSH] Error:", error);
        return { success: false, error: error.message };
    }
});

ipcMain.handle('ssh-key-install', async (event, { target, password, port }) => {
    // Generate unique ID for temp files
    const runId = Date.now().toString();
    const passFile = `/tmp/winborg-pass-${runId}`;
    const scriptFile = `/tmp/winborg-ssh-${runId}.py`;
    
    // HETZNER STORAGE BOX FIX:
    // Hetzner Storage Boxes require Port 23 for SSH key management (Port 22 is SFTP only with RFC4716 keys).
    // If we detect a Hetzner URL and no port is specified, force Port 23.
    const { isHetzner, finalPort, remoteUser } = resolveSshKeyInstallOptions(target, port);
    if (isHetzner && (!port || port === '22') && finalPort === '23') {
        console.log('[SSH-Install] Detected Hetzner Storage Box. Enforcing Port 23.');
    }
    
    const safePort = escapePythonSingleQuotedString(finalPort || '');
    const safeTarget = escapePythonSingleQuotedString(target);
    const safeRemoteUser = escapePythonSingleQuotedString(remoteUser);
    const safePassFile = escapePythonSingleQuotedString(passFile);
    
    // We will read the password from the temp file effectively verifying it's raw content
    const pythonScript = `
import pty
import os
import sys
import time
import subprocess

# Read password safely from file
try:
    with open('${safePassFile}', 'r') as f:
        password = f.read()
        # Safety trim: usually we don't want trailing newlines in passwords unless explicit.
        # But if the user's password HAS a trailing newline, this breaks it.
        # Given the Hex transfer method, we trust the content is exact.
        # However, to be safe against file system quirks:
        if password.endswith('\\n'):
            password = password[:-1]
except:
    print("Failed to read password file", flush=True)
    sys.exit(1)

target_host = '${safeTarget}'
target_port = '${safePort}'
remote_user = '${safeRemoteUser}'
use_sftp = ${isHetzner ? 'True' : 'False'}

def read(fd):
    return os.read(fd, 1024)

print("Starting PTY...", flush=True)
print(f"Password length: {len(password)}", flush=True)
if len(password) > 2:
    print(f"Password starts with: {password[:2]}...", flush=True)

# Try to get user safely without relying on controlling terminal
try:
    import pwd
    username = pwd.getpwuid(os.getuid()).pw_name
    print(f"User: {username}", flush=True)
except:
    print("User: (detection failed)", flush=True)

try:
    pid, fd = pty.fork()
except Exception as e:
    print(f"Fork failed: {e}", flush=True)
    sys.exit(1)

if pid == 0:
    # Child
    try:
        # Use execvp to find ssh-copy-id in PATH automatically
        # Expand user path manually just in case
        pubkey = os.path.expanduser('~/.ssh/id_ed25519.pub')
        print(f"Using key: {pubkey}", flush=True)
        
        if not os.path.exists(pubkey):
             rsa = os.path.expanduser('~/.ssh/id_rsa.pub')
             if os.path.exists(rsa):
                 print(f"Ed25519 not found, switching to RSA: {rsa}", flush=True)
                 pubkey = rsa
             else:
                 sys.stderr.write(f"Public key not found at {pubkey}\\n")
                 sys.exit(1)

        # SELECT STRATEGY
        if use_sftp: # use_sftp is True for Hetzner detected via IS_HETZNER flag or hostname
             # HETZNER SPECIAL: Use install-ssh-key command
             # Logic: pipe local key to remote install-ssh-key command via ssh
             
             cmd_str = f"cat {pubkey} | ssh -p {target_port if target_port else '23'} -o StrictHostKeyChecking=no -o PreferredAuthentications=password,keyboard-interactive {target_host} install-ssh-key"
             
             print(f"Running Hetzner native install command: {cmd_str}", flush=True)
             # We must run via shell to handle the pipe
             os.execvp('bash', ['bash', '-c', cmd_str])
        else:
             # GENERIC LINUX: Use standard ssh-copy-id
             args = [
                'ssh-copy-id', 
                '-i', pubkey, 
                '-o', 'StrictHostKeyChecking=no',
                '-o', 'PreferredAuthentications=password,keyboard-interactive'
             ]
             if target_port: args.extend(['-p', target_port])
             args.append(target_host)
             
             print(f"Running standard ssh-copy-id: {args}", flush=True)
             os.execvp('ssh-copy-id', args)

    except Exception as e:
        sys.stderr.write(f"Exec failed: {e}\\n")
        sys.exit(1)
else:
    # Parent (PTY Handler)
    # Simple loop that just handles password Authentication.
    # The Child command (ssh-copy-id OR ssh ... install-ssh-key) handles the logic.
    try:
        output = b""
        password_sent = False
        
        while True:
            try:
                chunk = read(fd)
                if not chunk: break
                
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()
                
                output += chunk
                lower_chunk = chunk.lower()

                # --- 1. Auth ---
                if b"continue connecting" in lower_chunk:
                    print("\\n[PTY] Host check detected, sending yes...", flush=True)
                    os.write(fd, b"yes\\n")
                    time.sleep(1.0)
                
                if b"password:" in lower_chunk and not password_sent:
                    print("\\n[PTY] Prompt detected, sending password...", flush=True)
                    time.sleep(0.5)
                    os.write(fd, password.encode() + b'\\r')
                    password_sent = True 
                    time.sleep(1.0)
                
                if b"permission denied" in lower_chunk and password_sent:
                     print("\\n[PTY] Permission denied detected.", flush=True)
                     password_sent = False
                    
            except OSError:
                break
    except Exception as e:
        print(f"Parent loop error: {e}", flush=True)
        sys.exit(1)

        
    # Wait for child
    _, status = os.waitpid(pid, 0)
    # Forward exit code
    exit_code = os.WEXITSTATUS(status)
    print(f"Child exited with {exit_code}", flush=True)
    sys.exit(exit_code)
`;

    const targetDistro = await getPreferredWslDistro();
    const wslBaseArgs = targetDistro ? ['-d', targetDistro] : [];

    try {
        // 1. Write password to temp file
        await wslWriteFile(wslBaseArgs, passFile, password, { timeoutMs: 20000, restrictPerms: true });

        // 2. Write python script to temp file
        await wslWriteFile(wslBaseArgs, scriptFile, pythonScript, { timeoutMs: 30000, restrictPerms: true });
        
        // 3. Run the script with python3 -u (unbuffered)
        console.log(`[SSH-Install] Running python PTY script on ${target}...`);
        const runProc = spawn('wsl', [...wslBaseArgs, '--exec', 'python3', '-u', scriptFile], { windowsHide: true });

        let out = '';
        let err = '';
        const result = await new Promise((resolve) => {
            registerManagedChild({
                map: activeProcesses,
                id: `ssh-key-install-${Date.now()}`,
                child: runProc,
                kind: 'process',
                timeoutMs: 10 * 60 * 1000,
                onStdout: (d) => { out += d.toString(); },
                onStderr: (d) => { err += d.toString(); },
                onExit: (code) => resolve({ code, timedOut: false }),
                onError: (e, meta) => resolve({ code: null, timedOut: !!meta?.timedOut, error: e?.message })
            });
        });

        // 4. Cleanup (best-effort but awaited)
        await wslCleanupFiles(wslBaseArgs, [scriptFile, passFile]);
        
        if (result.timedOut) {
            return { success: false, error: 'SSH key installation timed out.' };
        }

        if (result.code === 0) {
            return { success: true };
        } else {
            // Analyze output for common errors
            console.error("SSH Install Failed:", out, err);
            return { success: false, error: `Process exited with code ${result.code}.\nOutput: ${out}\nError: ${err}` };
        }
    } catch (e) {
        // Try cleanup on error
        await wslCleanupFiles(wslBaseArgs, [scriptFile, passFile]);
        return { success: false, error: e.message };
    }
});

ipcMain.handle('ssh-install-borg', async (event, { target, password, port }) => {
    // Generate unique ID for temp files
    const runId = Date.now().toString();
    const passFile = `/tmp/winborg-pass-${runId}`;
    const scriptFile = `/tmp/winborg-borg-${runId}.py`;
    
    // Default port
    const finalPort = port || '22';
    const safePort = escapePythonSingleQuotedString(finalPort);
    const safeTarget = escapePythonSingleQuotedString(target);
    const safePassFile = escapePythonSingleQuotedString(passFile);
    
    // Python script to handle the interactive session via PTY
    // This handles both SSH login (if needed) and sudo password (if needed)
    // using the SAME password provided.
    const pythonScript = `
import pty
import os
import sys
import time
import subprocess
import select
import base64

# Read password
try:
    with open('${safePassFile}', 'r') as f:
        password = f.read()
        if password.endswith('\\n'):
            password = password[:-1]
except:
    sys.exit(1)

target_host = '${safeTarget}'
target_port = '${safePort}'

def read(fd):
    return os.read(fd, 1024)

# The complex remote command to detect and install borg
# We check for borg, then check for apt-get, then try install.
remote_cmd = """
export DEBIAN_FRONTEND=noninteractive
if command -v borg >/dev/null 2>&1; then
    echo "WINBORG_STATUS: BORG_ALREADY_INSTALLED"
    exit 0
fi

if ! command -v apt-get >/dev/null 2>&1; then
    echo "WINBORG_STATUS: UNSUPPORTED_DISTRO"
    exit 1
fi

echo "WINBORG_STATUS: INSTALLING"
if [ "$(id -u)" -eq 0 ]; then
    apt-get update && apt-get install -y -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold" borgbackup
else
    # sudo will prompt for password, which our PTY handler will catch
    sudo -p "sudo_password_prompt:" apt-get update && sudo -p "sudo_password_prompt:" apt-get install -y -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold" borgbackup
fi
"""

# Base64 encode the script to avoid SSH/Shell escaping hell
b64_script = base64.b64encode(remote_cmd.encode()).decode()

# Robust execution strategy:
# 1. Create temp file using mktemp (safe)
# 2. Upload script to file
# 3. Execute with bash
# 4. Cleanup
# We use 'set -e' to ensure we exit on errors
final_cmd = f"fn=$(mktemp); echo {b64_script} | base64 -d > $fn; bash $fn; ret=$?; rm -f $fn; exit $ret"

ssh_cmd = [
    'ssh',
    '-p', target_port,
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'PreferredAuthentications=publickey,password,keyboard-interactive',
    '-o', 'ConnectTimeout=15', # Fail fast if no connection
    '-t', # Force pseudo-tty
    target_host,
    final_cmd
]

pid, fd = pty.fork()

if pid == 0:
    # Child
    try:
        os.execvp('ssh', ssh_cmd)
    except Exception as e:
        sys.exit(1)
else:
    # Parent
    try:
        output_buffer = b"" # Rolling buffer for pattern matching
        password_sent_count = 0
        last_pwd_time = 0
        
        while True:
            r, _, _ = select.select([fd], [], [], 0.1)
            if fd in r:
                try:
                    chunk = read(fd)
                    if not chunk: break
                except OSError:
                    break
                    
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()
                
                # Append to rolling buffer, keep last 200 chars to ensure we don't miss split patterns
                output_buffer += chunk
                if len(output_buffer) > 200:
                    output_buffer = output_buffer[-200:]
                
                lower_buffer = output_buffer.lower()
                
                # Answer verify host
                if b"continue connecting" in lower_buffer:
                    print("\\n[PTY] Host check detected, sending yes...", flush=True)
                    os.write(fd, b"yes\\n")
                    # Clear buffer to avoid re-triggering? 
                    # Actually better to just ensure we don't loop fast.
                    time.sleep(1.0)
                    output_buffer = b""

                # Answer Password Prompts (SSH or explicit Sudo)
                # Matches "password:" or our custom "sudo_password_prompt:"
                if (b"password:" in lower_buffer or b"sudo_password_prompt:" in lower_buffer):
                     now = time.time()
                     # Simple debounce: wait at least 2 seconds between passwords
                     if now - last_pwd_time > 2.0:
                         print("\\n[PTY] Password prompt detected, sending password...", flush=True)
                         time.sleep(0.5)
                         os.write(fd, password.encode() + b'\\n')
                         last_pwd_time = time.time()
                         password_sent_count += 1
                         output_buffer = b"" # Reset buffer after handling
            else:
                # Check if child exited
                if os.waitpid(pid, os.WNOHANG) != (0, 0):
                    break
                    
    except Exception as e:
        print(f"Parent loop error: {e}", flush=True)


    # Wait for child
    try:
        _, status = os.waitpid(pid, 0)
        exit_code = os.WEXITSTATUS(status)
    except:
        exit_code = 1
        
    print(f"Child exited with {exit_code}", flush=True)
    sys.exit(exit_code)
`;

    const targetDistro = await getPreferredWslDistro();
    const wslBaseArgs = targetDistro ? ['-d', targetDistro] : [];

    try {
        await wslWriteFile(wslBaseArgs, passFile, password, { timeoutMs: 20000, restrictPerms: true });
        await wslWriteFile(wslBaseArgs, scriptFile, pythonScript, { timeoutMs: 30000, restrictPerms: true });
        
        const runProc = spawn('wsl', [...wslBaseArgs, '--exec', 'python3', '-u', scriptFile], { windowsHide: true });

        let out = '';
        let err = '';
        const result = await new Promise((resolve) => {
            registerManagedChild({
                map: activeProcesses,
                id: `ssh-install-borg-${Date.now()}`,
                child: runProc,
                kind: 'process',
                timeoutMs: 30 * 60 * 1000,
                onStdout: (d) => { out += d.toString(); },
                onStderr: (d) => { err += d.toString(); },
                onExit: (code) => resolve({ code, timedOut: false }),
                onError: (e, meta) => resolve({ code: null, timedOut: !!meta?.timedOut, error: e?.message })
            });
        });

        await wslCleanupFiles(wslBaseArgs, [scriptFile, passFile]);

        if (result.timedOut) {
            return { success: false, error: 'Remote Borg installation timed out.', details: (out + err).slice(0, 6000) };
        }

        if (result.code === 0) {
            return { success: true, output: out };
        } else {
            return { success: false, error: "Usage Error or Failed. Check Logs.", details: out + err };
        }
    } catch (e) {
        await wslCleanupFiles(wslBaseArgs, [scriptFile, passFile]);
        return { success: false, error: e.message };
    }
});

// ssh's -p option, only when a port is given (otherwise ssh's default or ~/.ssh/config applies).
function sshPortArgs(port) {
    const p = String(port || '').trim();
    return p ? ['-p', p] : [];
}

// Last meaningful line of ssh's stderr, for error messages (without host-key notices).
function sshErrorDetail(stderr) {
    const lines = String(stderr || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !/^warning: permanently added/i.test(l) && !/^debug\d?:/i.test(l));
    const last = (lines[lines.length - 1] || '').replace(/^ssh:\s*/i, '').slice(0, 300);
    if (!last) return '';
    return `SSH: ${/[.!?]$/.test(last) ? last : last + '.'}`;
}

// TEST SSH CONNECTION (Key Based)
ipcMain.handle('ssh-test-connection', async (event, { target, port }) => {
    // 'ls -d .' is widely supported and proves we have a shell and filesystem access.
    const remoteCmd = "ls -d .";
    
    const targetDistro = await getPreferredWslDistro();
    const wslBaseArgs = targetDistro ? ['-d', targetDistro] : [];
    
    const spawnArgs = [
        ...wslBaseArgs,
        '--',
        'ssh',
        // Only pass -p when the URL has a port, so a Port in ~/.ssh/config still applies.
        ...sshPortArgs(port),
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'UserKnownHostsFile=/dev/null',
        target,
        remoteCmd
    ];

    console.log(`[SSH-Test] Spawning: wsl ${spawnArgs.join(' ')}`);
    
    // Close stdin immediately so forced-command servers (e.g. borg serve) get
    // EOF and exit promptly instead of hanging until our timeout fires.
    const res = await spawnCapture('wsl', spawnArgs, { timeoutMs: 20000, stdin: '' });
    if (!res.error && res.code === 0) return { success: true };

    // SSH exit code 255 = SSH transport/authentication failure. Any other code means
    // SSH connected and authenticated, only the remote command failed or was replaced.
    const combined = ((res.stdout || '') + '\n' + (res.stderr || '')).toLowerCase();
    if (res.code !== null && res.code !== 255) {
        // Forced borg serve (e.g. borgserver): borg is confirmed by the server itself.
        if (combined.includes('borg') || combined.includes('repository') || combined.includes('pty allocation request failed')) {
            console.log('[SSH-Test] Detected forced borg serve (restricted shell). Connection OK.');
            return { success: true, restrictedShell: true };
        }
        // Servers that allow interactive logins and borg but refuse other commands
        // passed to ssh ("You are not permitted to execute this command.", #303).
        // Authentication worked, so the connection is fine; the borg check runs next.
        console.log(`[SSH-Test] Authenticated, remote command refused (exit ${res.code}). Connection OK.`);
        return { success: true };
    }

    // If the connection timed out, check if we got any output indicating SSH
    // itself connected but the forced command (borg serve) hung waiting for input.
    if (res.timedOut && combined.length > 5) {
        if (combined.includes('borg') || combined.includes('pty allocation')) {
            console.log('[SSH-Test] Timeout with borg markers — restricted shell. Connection OK.');
            return { success: true, restrictedShell: true };
        }
    }

    console.log('[SSH-Test] Failed:', (res.stdout || '').slice(0, 1000), (res.stderr || '').slice(0, 1000));
    if (res.timedOut) return { success: false, error: 'Connection test timed out.' };
    const detail = sshErrorDetail(res.stderr);
    return {
        success: false,
        error: detail
            ? `${detail} Please ensure SSH keys are deployed and the host is reachable.`
            : 'Connection failed. Please ensure SSH Keys are deployed and host is reachable.'
    };
});

// CHECK IF BORG INSTALLED ON REMOTE
ipcMain.handle('ssh-check-borg', async (event, { target, port }) => {
    const targetDistro = await getPreferredWslDistro();
    const wslBaseArgs = targetDistro ? ['-d', targetDistro] : [];

    // Helper to run a command ROBUSTLY using direct args
    const runRemote = (remoteCmd) => {
        return new Promise((resolve) => {
            const spawnArgs = [
                ...wslBaseArgs,
                '--',
                'ssh',
                ...sshPortArgs(port),
                '-o', 'BatchMode=yes',
                '-o', 'StrictHostKeyChecking=no',
                '-o', 'UserKnownHostsFile=/dev/null',
                target,
                remoteCmd
            ];
            
            console.log(`[SSH-Check-Borg] Try: ${remoteCmd}`);
            spawnCapture('wsl', spawnArgs, { timeoutMs: 20000, stdin: '' }).then((res) => {
                const out = (res.stdout || '').trim();
                const err = (res.stderr || '').trim();
                const full = (out + '\n' + err).trim();
                const code = (res.error && res.code === null) ? 1 : (res.code ?? 1);
                resolve({ code, out, err, full, timedOut: !!res.timedOut });
            });
        });
    };

    try {
        // [Strategy: Direct Probe]
        const candidates = [
            'borg -V',              // Standard PATH
            '/usr/bin/borg -V',     // Absolute standard
            '/usr/local/bin/borg -V' // Local custom
        ];

        const probeResults = [];
        for (const cmd of candidates) {
            const res = await runRemote(cmd);
            console.log(`[SSH-Check-Borg] Result for '${cmd}': Code=${res.code}`);
            probeResults.push(res);
            
            if (res.code === 0 && (res.full.includes('borg') || res.full.match(/\d+\.\d+\.\d+/))) {
                console.log(`[SSH-Check-Borg] SUCCESS with '${cmd}'`);
                const vMatch = res.full.match(/(\d+\.\d+\.\d+)/);
                const usedPath = cmd.split(' ')[0];
                return { success: true, path: usedPath, version: vMatch ? vMatch[1] : 'unknown' };
            }
        }

        // [Strategy: Hetzner Storage Box Fallback]
        // Hetzner Storage Boxes (and some others) return "Command not found" for 'borg' BUT list it in 'help'.
        // See screenshot: "Available as server side backend: borg"
        const helpRes = await runRemote('help');
        if (helpRes.full.includes('Available as server side backend') && helpRes.full.includes('borg')) {
             console.log(`[SSH-Check-Borg] SUCCESS via 'help' detection (Restricted Shell)`);
             return { success: true, path: 'borg', version: 'restricted-shell' };
        }

        // [Strategy: Borgserver / forced borg-serve detection]
        // borgserver (Nold360/borgserver) uses SSH forced commands that always run
        // 'borg serve --restrict-to-path ...'. Any command we send gets ignored and
        // borg serve runs instead, producing borg protocol output or exiting silently.
        // A non-255 exit code means SSH itself connected successfully.
        // Re-use results from the direct probe above to avoid extra SSH round-trips.
        for (const probeRes of probeResults) {
            const lower = probeRes.full.toLowerCase();
            // Check for borg markers or PTY rejection (restricted shell indicator)
            if (probeRes.code !== 255 &&
                (lower.includes('borg') || lower.includes('repository') || lower.includes('negotiate') || lower.includes('pty allocation'))) {
                console.log(`[SSH-Check-Borg] SUCCESS via forced borg-serve detection (borgserver)`);
                return { success: true, path: 'borg', version: 'forced-borg-serve' };
            }
        }
        // Also detect if all probes connected (non-255) but produced no useful text —
        // typical for borg serve exiting silently on immediate EOF.
        const allConnected = probeResults.length > 0 && probeResults.every(r => r.code !== 255 && r.code !== 0);
        if (allConnected) {
            console.log(`[SSH-Check-Borg] All probes returned non-255/non-0 — likely forced command (borgserver). Accepting.`);
            return { success: true, path: 'borg', version: 'forced-borg-serve' };
        }

        // [Strategy: Shell Script]
        // Only run complex scripts if basic probes failed.
        // This is safe for standard servers but will fail on Restricted Shells.
        const checkScript = [
            'if command -v borg >/dev/null 2>&1; then echo "FOUND:borg"; borg -V; exit 0;',
            'elif command -v /usr/bin/borg >/dev/null 2>&1; then echo "FOUND:/usr/bin/borg"; /usr/bin/borg -V; exit 0;',
            'elif command -v /usr/local/bin/borg >/dev/null 2>&1; then echo "FOUND:/usr/local/bin/borg"; /usr/local/bin/borg -V; exit 0;',
            'else echo "NOT_FOUND"; exit 1; fi'
        ].join(' ');
        
        // Pass script safe inside quotes is handled by SSH, 
        // but 'bash -c' is often safer for complex scripts on the REMOTE side if shell is available.
        // But for consistency let's use the direct spawn which passes validation.
        const attemptScript = await runRemote(checkScript);
        if (attemptScript.code === 0 && attemptScript.out.includes('FOUND:')) {
             const match = attemptScript.out.match(/FOUND:(.*?)[\r\n]/);
             const foundPath = match ? match[1].trim() : 'borg';
             const vMatch = attemptScript.out.match(/(\d+\.\d+\.\d+)/);
             return { success: true, path: foundPath, version: vMatch ? vMatch[1] : 'unknown' };
        }

        return { success: false, error: "Borg binary not found in standard paths." };

    } catch (e) {
        return { success: false, error: e.message };
    }
});
