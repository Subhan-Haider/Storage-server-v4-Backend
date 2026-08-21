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
  
  data.apps[appIndex].pages = pages;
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
  importBackup
};
