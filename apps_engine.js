const fs = require('fs');
const path = require('path');
const crypto = require('crypto');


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

function ensureAppsFile() {
  const filePath = getAppsPath();
  if (!fs.existsSync(filePath)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, encryptData({ apps: [], crashes: [], devices: [], events: [] }));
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
    parsed.apps = parsed.apps.map(a => ({ ...a, config: a.config || {}, pages: a.pages || [] }));
    return parsed;
  } catch (err) {
    console.error("[AppsEngine] Error reading apps:", err);
    return { apps: [], crashes: [], devices: [] };
  }
}

function saveData(data) {
  const filePath = ensureAppsFile();
  fs.writeFileSync(filePath, encryptData(data));
}

// --- App Management ---

function getApps() {
  return getData().apps;
}

function createApp(name, subdomain, baseDomain, customId = null, folderId = null) {
  const data = getData();
  const apiKey = crypto.randomBytes(32).toString('hex');
  const newApp = {
    id: customId || crypto.randomUUID(),
    name,
    subdomain,
    baseDomain: baseDomain || 'lootops.me',
    apiKey,
    folderId,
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
  // Optional: Move apps in this folder to root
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
  
  // Fire Discord Webhook if configured
  const app = data.apps.find(a => a.id === appId);
  if (app && app.discordWebhookUrl) {
    fetch(app.discordWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{
          title: `🚨 New Crash Report: ${app.name}`,
          color: 16711680,
          fields: [
            { name: "Device Info", value: deviceInfo || "Unknown Device" },
            { name: "Error Log", value: `\`\`\`\n${(errorLog || "Unknown error").substring(0, 1000)}\n\`\`\`` }
          ],
          timestamp: report.timestamp
        }]
      })
    }).catch(err => console.error("[Discord Webhook] Failed to send crash alert:", err.message));
  }
  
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

// --- Notifications (FCM) ---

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
  sendNotification
};
