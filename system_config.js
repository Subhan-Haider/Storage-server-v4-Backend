const fs = require('fs');
const path = require('path');
const os = require('os');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'storage_data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const CONFIG_FILE = path.join(DATA_DIR, 'system_config.json');

const DEFAULT_CONFIG = {
  setupCompleted: false,
  backendHostname: process.env.BACKEND_HOSTNAME || 'storage.lootops.me',
  backendPort: parseInt(process.env.PORT || '5000', 10),
  baseDomain: process.env.BASE_DOMAIN || 'lootops.me',
  frontendUrl: process.env.FRONTEND_URL || 'https://storage.lootops.me',
  allowedOrigins: [
    'https://storage.lootops.me',
    'https://server.lootops.me',
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:3002',
    'http://localhost:5000',
    'http://localhost:5173',
    'http://localhost:8080',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:3001',
    'http://127.0.0.1:3002',
    'http://127.0.0.1:5000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:8080'
  ],
  adminEmails: ['setupg98@gmail.com', 'support@subhanh.com', 'support@subhan.tech'],
  tunnel: {
    enabled: true,
    mode: 'auto', // 'auto' | 'token' | 'config_file'
    tunnelName: 'deploye',
    token: '',
    credentialsFile: '',
    tunnelId: '',
    autoRestartPm2: true,
    cname: ''
  },
  updatedAt: new Date().toISOString()
};

function getSystemConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    return { ...DEFAULT_CONFIG };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      tunnel: {
        ...DEFAULT_CONFIG.tunnel,
        ...(raw.tunnel || {})
      }
    };
  } catch (err) {
    console.error('Error reading system_config.json:', err.message);
    return { ...DEFAULT_CONFIG };
  }
}

function updateSystemConfig(updates = {}) {
  const current = getSystemConfig();
  const updated = {
    ...current,
    ...updates,
    tunnel: {
      ...current.tunnel,
      ...(updates.tunnel || {})
    },
    updatedAt: new Date().toISOString()
  };

  if (updates.backendHostname && !updates.frontendUrl) {
    const proto = updates.backendHostname.includes('localhost') ? 'http' : 'https';
    updated.frontendUrl = `${proto}://${updates.backendHostname}`;
  }

  // Ensure frontend URL is in allowed origins
  if (updated.frontendUrl && !updated.allowedOrigins.includes(updated.frontendUrl)) {
    updated.allowedOrigins.push(updated.frontendUrl);
  }

  fs.writeFileSync(CONFIG_FILE, JSON.stringify(updated, null, 2), 'utf8');
  return updated;
}

module.exports = {
  getSystemConfig,
  updateSystemConfig,
  CONFIG_FILE
};

