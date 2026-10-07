const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');

const isWindows = process.platform === 'win32';

function getUploadPath() {
  return process.env.UPLOAD_PATH || (isWindows ? path.join(__dirname, "../uploads") : "/var/www/storage/uploads");
}

function getAppsPath() {
  return path.join(getUploadPath(), "apps.enc");
}

function getEncryptionKey() {
  const secret = process.env.JWT_SECRET || "default_unsafe_secret_key_change_me_in_production";
  return crypto.createHash('sha256').update(secret).digest();
}

const ALGORITHM = 'aes-256-gcm';

function encryptData(data) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(ALGORITHM, getEncryptionKey(), iv);
  
  let encrypted = cipher.update(JSON.stringify(data), 'utf8', 'hex');
  encrypted += cipher.final('hex');
  
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

function decryptData(encryptedStr) {
  try {
    const parts = encryptedStr.split(':');
    if (parts.length !== 3) throw new Error("Invalid encryption format");
    
    const iv = Buffer.from(parts[0], 'hex');
    const authTag = Buffer.from(parts[1], 'hex');
    const encryptedText = parts[2];
    
    const decipher = crypto.createDecipheriv(ALGORITHM, getEncryptionKey(), iv);
    decipher.setAuthTag(authTag);
    
    let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    
    return JSON.parse(decrypted);
  } catch (err) {
    console.error("[AppsEngine] Decryption failed:", err.message);
    return { apps: [], crashes: [], devices: [] };
  }
}

const DEFAULT_NOTIFICATION_SETTINGS = {
  discordEnabled: true,
  discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || "",
  emailEnabled: false,
  notificationEmails: [process.env.ADMIN_EMAIL].filter(Boolean),
  triggers: {
    crashReports: true,
    appOutages: true,
    appRestored: true,
    newDeployments: true
  }
};

function ensureAppsFile() {
  const filePath = getAppsPath();
  if (!fs.existsSync(filePath)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, encryptData({ 
      apps: [], 
      crashes: [], 
      devices: [], 
      events: [], 
      folders: [],
      subscribers: [],
      notificationSettings: DEFAULT_NOTIFICATION_SETTINGS 
    }));
  }
  return filePath;
}

function getData() {
  const filePath = ensureAppsFile();
  try {
    const rawData = fs.readFileSync(filePath, 'utf8');
    const parsed = decryptData(rawData);
    if (!parsed.events) parsed.events = [];
    if (!parsed.devices) parsed.devices = [];
    if (!parsed.folders) parsed.folders = [];
    if (!parsed.subscribers) parsed.subscribers = [];
    if (!parsed.notificationSettings) parsed.notificationSettings = { ...DEFAULT_NOTIFICATION_SETTINGS };
    parsed.apps = parsed.apps.map(a => ({ 
      ...a, 
      config: a.config || {}, 
      pages: a.pages || [],
      discordWebhookUrl: a.discordWebhookUrl || "",
      notificationEmails: a.notificationEmails || []
    }));
    return parsed;
  } catch (err) {
    console.error("[AppsEngine] Error reading apps:", err);
    return { apps: [], crashes: [], devices: [], subscribers: [], notificationSettings: DEFAULT_NOTIFICATION_SETTINGS };
  }
}

function saveData(data) {
  const filePath = ensureAppsFile();
  fs.writeFileSync(filePath, encryptData(data));
}

// --- Notification Settings & Dispatcher ---

function getNotificationSettings() {
  const data = getData();
  return data.notificationSettings || DEFAULT_NOTIFICATION_SETTINGS;
}

function updateNotificationSettings(settings) {
  const data = getData();
  data.notificationSettings = {
    ...data.notificationSettings,
    ...settings,
    triggers: {
      ...(data.notificationSettings?.triggers || DEFAULT_NOTIFICATION_SETTINGS.triggers),
      ...(settings?.triggers || {})
    }
  };
  saveData(data);
  return data.notificationSettings;
}

function sendDiscordPayload(webhookUrl, payload) {
  if (!webhookUrl || !webhookUrl.startsWith("http")) return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      const parsedUrl = new URL(webhookUrl);
      const client = parsedUrl.protocol === "https:" ? https : http;
      const dataStr = JSON.stringify(payload);
      
      const req = client.request({
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(dataStr)
        }
      }, (res) => {
        resolve(res.statusCode >= 200 && res.statusCode < 300);
      });
      
      req.on("error", (err) => {
        console.error("[Apps Notification] Discord error:", err.message);
        resolve(false);
      });
      req.write(dataStr);
      req.end();
    } catch (e) {
      console.error("[Apps Notification] Discord dispatch error:", e.message);
      resolve(false);
    }
  });
}

async function dispatchAppNotification(appId, eventType, { title, description, fields = [], severity = "warning", color = null }) {
  const data = getData();
  const settings = data.notificationSettings || DEFAULT_NOTIFICATION_SETTINGS;
  
  // Check trigger preference
  if (settings.triggers && settings.triggers[eventType] === false) {
    return { sent: false, reason: "Trigger disabled in settings" };
  }

  const app = (appId && data.apps.find(a => a.id === appId)) || null;
  const appName = app ? app.name : (appId || "Global App Service");
  const appUrl = app ? `https://${app.subdomain}.${app.baseDomain || 'lootops.me'}` : "";

  const embedColor = color || (severity === "critical" ? 15548997 : severity === "error" ? 15158332 : severity === "success" ? 3066993 : 5793266);

  const discordPayload = {
    embeds: [{
      title: `📱 ${appName}: ${title}`,
      description: description || "",
      url: appUrl || undefined,
      color: embedColor,
      fields: [
        ...(appUrl ? [{ name: "🌐 App URL", value: `[${appUrl}](${appUrl})`, inline: true }] : []),
        ...fields
      ],
      footer: {
        text: `LootOps Apps & Rooms Notification Engine • ${new Date().toLocaleString()}`
      },
      timestamp: new Date().toISOString()
    }]
  };

  // 1. Send to Global Discord Webhook if enabled
  if (settings.discordEnabled && settings.discordWebhookUrl) {
    sendDiscordPayload(settings.discordWebhookUrl, discordPayload).catch(() => {});
  }

  // 2. Send to App-specific Discord Webhook if configured and different from global
  if (app && app.discordWebhookUrl && app.discordWebhookUrl !== settings.discordWebhookUrl) {
    sendDiscordPayload(app.discordWebhookUrl, discordPayload).catch(() => {});
  }

  // 3. Send Email Notification if enabled
  if (settings.emailEnabled && (settings.notificationEmails?.length || app?.notificationEmails?.length)) {
    const recipients = Array.from(new Set([
      ...(settings.notificationEmails || []),
      ...(app?.notificationEmails || [])
    ])).filter(Boolean);

    if (recipients.length > 0 && global.sendAppEmailAlert) {
      global.sendAppEmailAlert({
        to: recipients,
        subject: `[${severity.toUpperCase()}] ${appName}: ${title}`,
        title: `${appName}: ${title}`,
        message: description,
        fields,
        appUrl
      });
    }
  }

  return { sent: true };
}

// --- App Management ---

function getApps() {
  return getData().apps;
}

function createApp(name, subdomain, baseDomain, customId = null, folderId = null, discordWebhookUrl = "", notificationEmails = []) {
  const data = getData();
  const apiKey = crypto.randomBytes(32).toString('hex');
  const newApp = {
    id: customId || crypto.randomUUID(),
    name,
    subdomain,
    baseDomain: baseDomain || 'lootops.me',
    apiKey,
    folderId,
    discordWebhookUrl: discordWebhookUrl || "",
    notificationEmails: Array.isArray(notificationEmails) ? notificationEmails : [],
    createdAt: new Date().toISOString()
  };
  data.apps.push(newApp);
  saveData(data);
  return newApp;
}

function getAppByApiKey(apiKey) {
  const data = getData();
  return data.apps.find(a => a.apiKey === apiKey);
}

function updateApp(appId, updates) {
  const data = getData();
  const appIndex = data.apps.findIndex(a => a.id === appId);
  if (appIndex === -1) return null;
  
  data.apps[appIndex] = { ...data.apps[appIndex], ...updates };
  saveData(data);
  return data.apps[appIndex];
}

function updateAppConfig(appId, config) {
  const data = getData();
  const appIndex = data.apps.findIndex(a => a.id === appId);
  if (appIndex === -1) return null;
  
  data.apps[appIndex].config = config;
  saveData(data);
  return data.apps[appIndex].config;
}

function getAppConfig(apiKey) {
  const app = getAppByApiKey(apiKey);
  return app ? (app.config || {}) : null;
}

function updateAppPages(appId, pages) {
  const data = getData();
  const appIndex = data.apps.findIndex(a => a.id === appId);
  if (appIndex === -1) return null;
  
  // Normalize paths to ensure leading slash
  const normalizedPages = (Array.isArray(pages) ? pages : []).map(p => {
    let clean = (p.path || "").trim();
    if (clean && !clean.startsWith("/")) clean = "/" + clean;
    return { ...p, path: clean || "/" };
  });

  data.apps[appIndex].pages = normalizedPages;
  saveData(data);
  return data.apps[appIndex];
}

function getAppPages(appId) {
  const data = getData();
  const app = data.apps.find(a => a.id === appId);
  return app ? (app.pages || []) : [];
}

function deleteApp(appId) {
  const data = getData();
  data.apps = data.apps.filter(a => a.id !== appId);
  data.crashes = data.crashes.filter(c => c.appId !== appId);
  data.devices = data.devices.filter(d => d.appId !== appId);
  saveData(data);
  return true;
}

// --- Folders Management ---

function getFolders() {
  return getData().folders;
}

function createFolder(name) {
  const data = getData();
  const newFolder = {
    id: crypto.randomUUID(),
    name,
    createdAt: new Date().toISOString()
  };
  data.folders.push(newFolder);
  saveData(data);
  return newFolder;
}

function updateFolder(folderId, name) {
  const data = getData();
  const folderIndex = data.folders.findIndex(f => f.id === folderId);
  if (folderIndex === -1) return null;
  
  data.folders[folderIndex].name = name;
  saveData(data);
  return data.folders[folderIndex];
}

function deleteFolder(folderId) {
  const data = getData();
  data.folders = data.folders.filter(f => f.id !== folderId);
  data.apps.forEach(app => {
    if (app.folderId === folderId) {
      app.folderId = null;
    }
  });
  saveData(data);
  return true;
}

// --- Crash Reports ---

function getCrashes(appId) {
  const data = getData();
  return data.crashes.filter(c => c.appId === appId);
}

function clearCrashes(appId) {
  const data = getData();
  const initialLength = data.crashes.length;
  data.crashes = data.crashes.filter(c => c.appId !== appId);
  if (data.crashes.length < initialLength) {
    saveData(data);
    return true;
  }
  return false;
}

function addCrashReport(appId, errorLog, deviceInfo) {
  const data = getData();
  const report = {
    id: crypto.randomUUID(),
    appId,
    errorLog,
    deviceInfo,
    timestamp: new Date().toISOString()
  };
  data.crashes.push(report);
  saveData(data);
  
  // Dispatch notification via discord & email
  dispatchAppNotification(appId, 'crashReports', {
    title: "🚨 Unhandled Crash Detected",
    description: `A new unhandled crash occurred on client device.`,
    severity: "critical",
    fields: [
      { name: "Device Info", value: `\`${deviceInfo || "Unknown Device"}\``, inline: true },
      { name: "Error Snippet", value: `\`\`\`\n${(errorLog || "Unknown error").substring(0, 800)}\n\`\`\`` }
    ]
  }).catch(err => console.error("[AppsEngine] Failed to dispatch crash alert:", err.message));
  
  return report;
}

// --- Analytics ---

function getAppEvents(appId) {
  const data = getData();
  return data.events.filter(e => e.appId === appId);
}

function logAppEvent(appId, eventName, deviceInfo) {
  const data = getData();
  const event = {
    id: crypto.randomUUID(),
    appId,
    eventName,
    deviceInfo,
    timestamp: new Date().toISOString()
  };
  data.events.push(event);
  
  // Cleanup events older than 30 days
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).getTime();
  data.events = data.events.filter(e => new Date(e.timestamp).getTime() > thirtyDaysAgo);
  
  saveData(data);
  return event;
}

// --- Notifications (FCM / WebSocket) ---

function getDevices(appId) {
  const data = getData();
  return data.devices.filter(d => d.appId === appId);
}

function registerDevice(appId, fcmToken, deviceName) {
  const data = getData();
  const existing = data.devices.find(d => d.fcmToken === fcmToken && d.appId === appId);
  if (existing) {
    existing.deviceName = deviceName;
    existing.updatedAt = new Date().toISOString();
  } else {
    data.devices.push({
      appId,
      fcmToken,
      deviceName,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
  }
  saveData(data);
}

function deleteDevice(appId, fcmToken) {
  const data = getData();
  const initialLength = data.devices.length;
  data.devices = data.devices.filter(d => !(d.appId === appId && d.fcmToken === fcmToken));
  if (data.devices.length < initialLength) {
    saveData(data);
    return true;
  }
  return false;
}

async function sendNotification(appId, title, body, targetToken = null) {
  if (global.sendWSNotification) {
    return global.sendWSNotification(appId, title, body, targetToken);
  }
  return { success: false, message: "WebSocket server not running" };
}

// --- Email Subscribers / Waitlist ---

function addSubscriber(appIdOrSubdomain, email) {
  if (!email || !email.includes("@")) throw new Error("Valid email required");
  const data = getData();
  if (!data.subscribers) data.subscribers = [];

  const app = data.apps.find(a => a.id === appIdOrSubdomain || a.subdomain === appIdOrSubdomain);
  const appId = app ? app.id : appIdOrSubdomain;
  const appName = app ? app.name : "App";

  const cleanEmail = email.trim().toLowerCase();
  const existing = data.subscribers.find(s => s.appId === appId && s.email === cleanEmail);
  if (existing) {
    return { success: true, message: "Already subscribed", subscriber: existing };
  }

  const newSub = {
    id: crypto.randomUUID(),
    appId,
    email: cleanEmail,
    subscribedAt: new Date().toISOString()
  };

  data.subscribers.push(newSub);
  saveData(data);

  // Dispatch alert to Discord & Email
  dispatchAppNotification(appId, "newSubscriber", {
    severity: "info",
    title: "New Waitlist / Email Subscriber",
    description: `A new user subscribed for updates on **${appName}**: \`${cleanEmail}\``,
    fields: [
      { name: "📧 Subscriber Email", value: cleanEmail, inline: true },
      { name: "📱 App Name", value: appName, inline: true }
    ]
  });

  return { success: true, message: "Subscribed successfully", subscriber: newSub };
}

function getSubscribers(appId) {
  const data = getData();
  if (!data.subscribers) return [];
  return data.subscribers.filter(s => s.appId === appId);
}

function deleteSubscriber(appId, subscriberId) {
  const data = getData();
  if (!data.subscribers) return false;
  const initialLength = data.subscribers.length;
  data.subscribers = data.subscribers.filter(s => !(s.appId === appId && s.id === subscriberId));
  if (data.subscribers.length < initialLength) {
    saveData(data);
    return true;
  }
  return false;
}

// --- Backup & Restore ---

function exportBackup() {
  const data = getData();
  return {
    version: "1.0",
    exportedAt: new Date().toISOString(),
    apps: data.apps || [],
    folders: data.folders || [],
    crashes: data.crashes || [],
    events: data.events || [],
    devices: data.devices || [],
    subscribers: data.subscribers || [],
    notificationSettings: data.notificationSettings || DEFAULT_NOTIFICATION_SETTINGS
  };
}

function importBackup(backup, mode = "merge") {
  if (!backup || (!Array.isArray(backup.apps) && !Array.isArray(backup.folders))) {
    throw new Error("Invalid backup format: missing apps or folders array");
  }

  const currentData = getData();
  const backupApps = Array.isArray(backup.apps) ? backup.apps : [];
  const backupFolders = Array.isArray(backup.folders) ? backup.folders : [];
  const backupCrashes = Array.isArray(backup.crashes) ? backup.crashes : [];
  const backupEvents = Array.isArray(backup.events) ? backup.events : [];
  const backupDevices = Array.isArray(backup.devices) ? backup.devices : [];
  const backupSubscribers = Array.isArray(backup.subscribers) ? backup.subscribers : [];

  let restoredCount = 0;
  let updatedCount = 0;
  let foldersRestored = 0;

  if (mode === "overwrite") {
    currentData.apps = backupApps;
    currentData.folders = backupFolders;
    currentData.crashes = backupCrashes;
    currentData.events = backupEvents;
    currentData.devices = backupDevices;
    currentData.subscribers = backupSubscribers;
    if (backup.notificationSettings) {
      currentData.notificationSettings = backup.notificationSettings;
    }
    saveData(currentData);
    return {
      mode: "overwrite",
      totalApps: currentData.apps.length,
      totalFolders: currentData.folders.length
    };
  }

  // "merge" mode: Do not delete ANY existing app. Restore missing apps or update matching apps.
  for (const bFolder of backupFolders) {
    const existingIdx = currentData.folders.findIndex(f => f.id === bFolder.id);
    if (existingIdx === -1) {
      currentData.folders.push(bFolder);
      foldersRestored++;
    } else {
      currentData.folders[existingIdx] = { ...currentData.folders[existingIdx], ...bFolder };
    }
  }

  for (const bApp of backupApps) {
    const existingIdx = currentData.apps.findIndex(a => a.id === bApp.id || (a.subdomain === bApp.subdomain && a.baseDomain === bApp.baseDomain));
    if (existingIdx === -1) {
      currentData.apps.push(bApp);
      restoredCount++;
    } else {
      const existing = currentData.apps[existingIdx];
      currentData.apps[existingIdx] = {
        ...existing,
        ...bApp,
        config: Object.keys(existing.config || {}).length > 0 ? existing.config : (bApp.config || {}),
        pages: (existing.pages && existing.pages.length > 0) ? existing.pages : (bApp.pages || [])
      };
      updatedCount++;
    }
  }

  for (const crash of backupCrashes) {
    if (!currentData.crashes.some(c => c.id === crash.id)) {
      currentData.crashes.push(crash);
    }
  }
  for (const device of backupDevices) {
    if (!currentData.devices.some(d => d.fcmToken === device.fcmToken && d.appId === device.appId)) {
      currentData.devices.push(device);
    }
  }
  for (const sub of backupSubscribers) {
    if (!currentData.subscribers.some(s => s.appId === sub.appId && s.email === sub.email)) {
      currentData.subscribers.push(sub);
    }
  }

  if (backup.notificationSettings && !currentData.notificationSettings?.discordWebhookUrl) {
    currentData.notificationSettings = { ...currentData.notificationSettings, ...backup.notificationSettings };
  }

  saveData(currentData);
  return {
    mode: "merge",
    restoredApps: restoredCount,
    updatedApps: updatedCount,
    restoredFolders: foldersRestored,
    totalApps: currentData.apps.length
  };
}

// --- Smart Favicon & App Icon Engine ---

const APP_ICON_KEYWORD_MAP = [
  { match: ['invoice', 'receipt', 'bill', 'billing'], emoji: '🧾', bg1: '#3b82f6', bg2: '#1d4ed8' },
  { match: ['quran', 'islamic', 'muslim', 'prayer', 'athan', 'masjid', 'ramadan'], emoji: '📖', bg1: '#10b981', bg2: '#047857' },
  { match: ['calendar', 'date', 'hijri', 'schedule'], emoji: '📅', bg1: '#6366f1', bg2: '#4338ca' },
  { match: ['currency', 'forex', 'exchange', 'converter', 'rate'], emoji: '💱', bg1: '#0ea5e9', bg2: '#0284c7' },
  { match: ['label', 'tag', 'barcode', 'stickers'], emoji: '🏷️', bg1: '#8b5cf6', bg2: '#6d28d9' },
  { match: ['parspot', 'parking', 'park', 'spot'], emoji: '🅿️', bg1: '#2563eb', bg2: '#1e40af' },
  { match: ['adshield', 'shield', 'vpn', 'proxy', 'security', 'guard', 'protect'], emoji: '🛡️', bg1: '#10b981', bg2: '#0f766e' },
  { match: ['inspect', 'audit', 'scan', 'check', 'probe'], emoji: '🔍', bg1: '#f59e0b', bg2: '#d97706' },
  { match: ['eye', 'habit', 'break', 'health', 'wellness', 'vision'], emoji: '👁️', bg1: '#14b8a6', bg2: '#0f766e' },
  { match: ['weather', 'climate', 'forecast', 'rain', 'cloud', 'sun'], emoji: '🌤️', bg1: '#38bdf8', bg2: '#0284c7' },
  { match: ['grocery', 'market', 'cart', 'shop', 'store'], emoji: '🛒', bg1: '#84cc16', bg2: '#4d7c0f' },
  { match: ['finance', 'budget', 'money', 'wallet', 'cash', 'bank', 'invest'], emoji: '💰', bg1: '#10b981', bg2: '#047857' },
  { match: ['task', 'flow', 'todo', 'kanban', 'project'], emoji: '✅', bg1: '#6366f1', bg2: '#4f46e5' },
  { match: ['pulse', 'streak'], emoji: '⚡', bg1: '#f59e0b', bg2: '#b45309' },
  { match: ['nutri', 'diet', 'food', 'nutrition', 'recipe', 'meal'], emoji: '🥗', bg1: '#22c55e', bg2: '#15803d' },
  { match: ['flappy', 'bird'], emoji: '🐤', bg1: '#eab308', bg2: '#ca8a04' },
  { match: ['game', 'pong', 'play', 'arcade', 'gamer'], emoji: '🎮', bg1: '#a855f7', bg2: '#7e22ce' },
  { match: ['canada', 'citizenship'], emoji: '🍁', bg1: '#ef4444', bg2: '#b91c1c' },
  { match: ['civic', 'prep', 'us '], emoji: '🇺🇸', bg1: '#3b82f6', bg2: '#1d4ed8' },
  { match: ['clean', 'cleaner', 'manager', 'storage'], emoji: '🧹', bg1: '#06b6d4', bg2: '#0e7490' },
  { match: ['language', 'vocab', 'speak', 'learn', 'translate'], emoji: '🗣️', bg1: '#f97316', bg2: '#c2410c' },
  { match: ['fitness', 'workout', 'gym', 'exercise', 'train'], emoji: '💪', bg1: '#ef4444', bg2: '#dc2626' },
  { match: ['posture', 'spine', 'back', 'ergonomic'], emoji: '🧘', bg1: '#8b5cf6', bg2: '#6d28d9' },
  { match: ['emoji', 'smuggle'], emoji: '😎', bg1: '#eab308', bg2: '#a16207' },
  { match: ['vault', 'lock', 'safe', 'secret'], emoji: '🔒', bg1: '#64748b', bg2: '#334155' },
  { match: ['balloon', 'pop'], emoji: '🎈', bg1: '#ec4899', bg2: '#be185d' },
  { match: ['clipboard', 'clip', 'copy', 'paste'], emoji: '📋', bg1: '#3b82f6', bg2: '#1d4ed8' },
  { match: ['calc', 'calculator', 'math'], emoji: '🧮', bg1: '#0284c7', bg2: '#0369a1' },
  { match: ['note', 'notepad', 'memo', 'pad', 'write'], emoji: '📝', bg1: '#eab308', bg2: '#b45309' },
  { match: ['chat', 'message', 'talk', 'social', 'inbox'], emoji: '💬', bg1: '#ec4899', bg2: '#be185d' },
  { match: ['music', 'audio', 'sound', 'song', 'pod'], emoji: '🎵', bg1: '#f43f5e', bg2: '#be123c' },
  { match: ['video', 'media', 'movie', 'film', 'stream'], emoji: '🎬', bg1: '#ef4444', bg2: '#b91c1c' },
  { match: ['photo', 'pic', 'camera', 'screenshot', 'image'], emoji: '📸', bg1: '#06b6d4', bg2: '#0e7490' },
  { match: ['code', 'dev', 'terminal', 'git', 'coder'], emoji: '💻', bg1: '#334155', bg2: '#0f172a' },
  { match: ['book', 'read', 'reader', 'library', 'novel'], emoji: '📚', bg1: '#f97316', bg2: '#c2410c' }
];

const APP_ICON_GRADIENTS = [
  { bg1: '#3b82f6', bg2: '#1d4ed8' },
  { bg1: '#6366f1', bg2: '#4338ca' },
  { bg1: '#8b5cf6', bg2: '#6d28d9' },
  { bg1: '#10b981', bg2: '#047857' },
  { bg1: '#f59e0b', bg2: '#d97706' },
  { bg1: '#ef4444', bg2: '#b91c1c' },
  { bg1: '#06b6d4', bg2: '#0e7490' },
  { bg1: '#ec4899', bg2: '#be185d' }
];

function getAppIconData(appOrName) {
  let name = '';
  let customEmoji = '';
  if (typeof appOrName === 'string') {
    name = appOrName;
  } else if (appOrName && typeof appOrName === 'object') {
    name = appOrName.name || appOrName.subdomain || '';
    if (appOrName.icon && appOrName.icon.length <= 4) {
      customEmoji = appOrName.icon;
    }
  }

  const cleanName = (name || '').trim();
  const lower = cleanName.toLowerCase();

  // If user specifically picked an emoji or short icon
  if (customEmoji) {
    let hash = 0;
    for (let i = 0; i < cleanName.length; i++) hash = cleanName.charCodeAt(i) + ((hash << 5) - hash);
    const g = APP_ICON_GRADIENTS[Math.abs(hash) % APP_ICON_GRADIENTS.length];
    return { emoji: customEmoji, bg1: g.bg1, bg2: g.bg2, isText: false };
  }

  for (const item of APP_ICON_KEYWORD_MAP) {
    if (item.match.some(m => lower.includes(m))) {
      return { emoji: item.emoji, bg1: item.bg1, bg2: item.bg2, isText: false };
    }
  }

  // Fallback: derive monogram initials
  const words = cleanName.split(/\s+/).filter(Boolean);
  let initials = '';
  if (words.length >= 2) {
    initials = (words[0][0] + words[1][0]).toUpperCase();
  } else if (words.length === 1 && words[0].length >= 2) {
    initials = words[0].slice(0, 2).toUpperCase();
  } else if (words.length === 1) {
    initials = words[0][0].toUpperCase();
  } else {
    initials = '🚀';
  }

  let hash = 0;
  for (let i = 0; i < cleanName.length; i++) hash = cleanName.charCodeAt(i) + ((hash << 5) - hash);
  const g = APP_ICON_GRADIENTS[Math.abs(hash) % APP_ICON_GRADIENTS.length];

  const isText = initials !== '🚀' && initials.length <= 2;
  return { emoji: initials, bg1: g.bg1, bg2: g.bg2, isText };
}

const SERVER_LOGO_BASE64 = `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Ai+4KIHdz46uoA515YufN15Yu87e4HDjxqnMBO67f/vX3n/75/gKlFdFhQnbiSuw82XpKWm5P3v6q76uC37d805V6i9ZqQk3Z7y8w3eFv4u8yPnhH38ePH4qK+7yV+Kk66+jK5h39c3tQyfhpD/U+1Yj8ePry/1j4vbtX6+vB1lZ166lr91BdaWfT6a6pLq83944X178Z1cT/qL67vLy8433/5n5e17uN/d/u1v7bVZWVs7b/13f019GvR033x55m6X3d/e25L/7bW3tzfPnz35f/9vdX37pv8k/b56X/35z8+NfdzbfbvxjX97X85f/Yl77q7Gv80p5Wbn+dO580K/P2v+Tf/5j/f228+e/P3+3tbX13PnzjXca7jbeuXPn78f+2vvn4z9/fb7hbse9u3fvnr8Le/4Zt5N/7Xj2bM+/b936s+Pexq4vbt/+c+/ezvvN/wV3Ld88b2/76qvvzn7+zZ+7/73t7t3bt3//8587duzY8ee9e/ce/PP27du3/7n/6u0f//vff/75z507/+vevvfXj3v3nt8Vd/f+/c7fv/vj7/e/+89f/1598P39e3v+fPjw3v799+9d+P77H+/f/+7+vf8DYWz594b2H8IAAAAASUVORK5CYII=`;

let cachedServerLogoBuffer = null;

function getServerLogoBuffer() {
  if (!cachedServerLogoBuffer) {
    const candidates = [
      path.join(__dirname, 'logo.png'),
      path.join(__dirname, 'public', 'logo.png'),
      path.join(__dirname, '../public/logo.png'),
      '/home/subhan/Cloud-frontend/public/logo.png',
      '/home/subhan/Cloud-backend/logo.png',
      '/var/www/storage/public/logo.png'
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        try {
          const buf = fs.readFileSync(c);
          if (buf && buf.length > 0) {
            cachedServerLogoBuffer = buf;
            break;
          }
        } catch (e) {}
      }
    }
    if (!cachedServerLogoBuffer || cachedServerLogoBuffer.length === 0) {
      cachedServerLogoBuffer = Buffer.from(SERVER_LOGO_BASE64, 'base64');
    }
  }
  return cachedServerLogoBuffer;
}

function getServerLogoSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <image href="data:image/png;base64,${SERVER_LOGO_BASE64}" width="128" height="128" preserveAspectRatio="xMidYMid meet" />
</svg>`;
}

function generateAppFaviconSvg(appOrName) {
  // Use the official server logo as the standard branded favicon
  return getServerLogoSvg();
}

function serveAppFavicon(app, req, res) {
  const reqPath = ((req && (req.path || req.url)) || '').toLowerCase();
  const isSvgReq = reqPath.endsWith('.svg');
  const isPngOrIcoReq = reqPath.endsWith('.png') || reqPath.endsWith('.ico') || reqPath.includes('favicon.ico') || reqPath.includes('logo.png');

  // 1. Check if app has custom uploaded icon/favicon/logo URL
  const customIcon = app ? (app.favicon || app.icon || app.logo) : null;
  if (customIcon && typeof customIcon === 'string') {
    if (customIcon.startsWith('http://') || customIcon.startsWith('https://')) {
      return res.redirect(302, customIcon);
    }
    if (customIcon.startsWith('data:image/')) {
      const parts = customIcon.split(',');
      const mime = parts[0].split(':')[1].split(';')[0];
      const buf = Buffer.from(parts[1], 'base64');
      res.setHeader('Content-Type', mime);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(buf);
    }
    if (customIcon.startsWith('<svg')) {
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(customIcon);
    }
  }

  // 2. Check if pages contain a favicon/icon asset
  const pages = (app && app.pages) || [];
  const iconPage = pages.find(p => {
    const np = (p.path || '').toLowerCase();
    return np === '/favicon.ico' || np === '/favicon.svg' || np === '/favicon.png' || np === '/icon.png';
  });

  if (iconPage && iconPage.content) {
    if (iconPage.content.startsWith('data:image/')) {
      const parts = iconPage.content.split(',');
      const mime = parts[0].split(':')[1].split(';')[0];
      const buf = Buffer.from(parts[1], 'base64');
      res.setHeader('Content-Type', mime);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(buf);
    }
    if (iconPage.content.startsWith('<svg')) {
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(iconPage.content);
    }
  }

  // 3. Fallback to official Server Logo (Same as server logo)
  if (isSvgReq) {
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(getServerLogoSvg());
  }

  const logoBuf = getServerLogoBuffer();
  res.setHeader('Content-Type', reqPath.endsWith('.ico') ? 'image/x-icon' : 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  return res.send(logoBuf);
}

module.exports = {
  getApps,
  getFolders,
  createFolder,
  updateFolder,
  deleteFolder,
  createApp,
  getAppByApiKey,
  updateApp,
  deleteApp,
  updateAppConfig,
  getAppConfig,
  updateAppPages,
  getAppPages,
  getCrashes,
  clearCrashes,
  addCrashReport,
  getAppEvents,
  logAppEvent,
  getDevices,
  registerDevice,
  deleteDevice,
  sendNotification,
  addSubscriber,
  getSubscribers,
  deleteSubscriber,
  getNotificationSettings,
  updateNotificationSettings,
  dispatchAppNotification,
  sendDiscordPayload,
  exportBackup,
  importBackup,
  getAppIconData,
  generateAppFaviconSvg,
  serveAppFavicon,
  getServerLogoBuffer,
  getServerLogoSvg
};
