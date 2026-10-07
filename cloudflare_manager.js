const fs = require('fs');
const path = require('path');
const os = require('os');
const yaml = require('yaml');
const { exec } = require('child_process');
const systemConfig = require('./system_config');

const isWindows = os.platform() === 'win32';

// Discover default .cloudflared directory
const defaultCloudflaredDir = path.join(os.homedir(), '.cloudflared');
if (!fs.existsSync(defaultCloudflaredDir)) {
  try { fs.mkdirSync(defaultCloudflaredDir, { recursive: true }); } catch (e) {}
}

const DEFAULT_CONFIG_PATH = path.join(defaultCloudflaredDir, 'deployments-config.yml');
const CONFIG_PATH = process.env.CLOUDFLARE_TUNNEL_CONFIG || DEFAULT_CONFIG_PATH;

// Ensure directory exists
const configDir = path.dirname(CONFIG_PATH);
if (!fs.existsSync(configDir)) {
  fs.mkdirSync(configDir, { recursive: true });
}

// Find credentials file dynamically if available
function findCredentialsFile() {
  try {
    if (fs.existsSync(defaultCloudflaredDir)) {
      const files = fs.readdirSync(defaultCloudflaredDir);
      const jsonCred = files.find(f => f.endsWith('.json') && !f.startsWith('cert') && f.length >= 36);
      if (jsonCred) {
        return path.join(defaultCloudflaredDir, jsonCred);
      }
    }
  } catch (e) {}
  return path.join(defaultCloudflaredDir, '9e06ff7a-bfa7-4c32-b05b-71996231cd6c.json');
}

// Create default file if it doesn't exist
function ensureConfigFile() {
  if (!fs.existsSync(CONFIG_PATH)) {
    const config = systemConfig.getSystemConfig();
    const credPath = config.tunnel?.credentialsFile || findCredentialsFile();
    const tunnelName = config.tunnel?.tunnelName || 'deploye';
    const backendHost = config.backendHostname || 'storage.lootops.me';
    const backendPort = config.backendPort || 5000;

    const defaultYaml = `tunnel: ${tunnelName}
credentials-file: ${credPath}

ingress:
  - hostname: ${backendHost}
    service: http://127.0.0.1:${backendPort}
  - service: http_status:404
`;
    fs.writeFileSync(CONFIG_PATH, defaultYaml, 'utf8');
  }
}

ensureConfigFile();

function readConfig() {
  ensureConfigFile();
  const file = fs.readFileSync(CONFIG_PATH, 'utf8');
  const doc = yaml.parseDocument(file);
  return doc;
}

function validateConfig(doc) {
  const json = doc.toJSON();
  if (!json || typeof json !== 'object') throw new Error("Invalid YAML structure");
  if (!json.tunnel) throw new Error("Missing 'tunnel' key");
  if (!json['credentials-file']) throw new Error("Missing 'credentials-file' key");
  if (!Array.isArray(json.ingress)) throw new Error("'ingress' must be an array");

  const lastRoute = json.ingress[json.ingress.length - 1];
  if (!lastRoute || lastRoute.service !== "http_status:404") {
    throw new Error("The last ingress route must be 'service: http_status:404'");
  }

  // Check duplicates
  const hostnames = new Set();
  const ports = new Set();

  for (const route of json.ingress) {
    if (route.hostname) {
      if (hostnames.has(route.hostname)) throw new Error(`Duplicate hostname found: ${route.hostname}`);
      hostnames.add(route.hostname);
    }
    if (route.service && (route.service.startsWith("http://localhost:") || route.service.startsWith("http://127.0.0.1:"))) {
      const port = route.service.split(":")[2];
      ports.add(port);
    }
  }
}

async function autoFixLocalhost() {
  try {
    ensureConfigFile();
    const fileContent = fs.readFileSync(CONFIG_PATH, 'utf8');
    const doc = yaml.parseDocument(fileContent);
    const ingressNode = doc.get('ingress');
    if (ingressNode && ingressNode.items) {
      let changed = false;
      const config = systemConfig.getSystemConfig();
      const primaryHost = config.backendHostname || 'storage.lootops.me';
      const backendPort = config.backendPort || 5000;

      let hasPrimaryRoute = false;
      ingressNode.items.forEach(item => {
        if (item.has('hostname')) {
          const h = item.get('hostname');
          if (h === primaryHost || h === 'storage.subhanh.com' || h === 'storage.lootops.me') {
            hasPrimaryRoute = true;
          }
        }
        if (item.has('service')) {
          let svc = item.get('service');
          if (typeof svc === 'string' && svc.startsWith('http://localhost:')) {
            item.set('service', svc.replace('http://localhost:', 'http://127.0.0.1:'));
            changed = true;
          }
        }
      });

      if (!hasPrimaryRoute && primaryHost) {
        const newRoute = doc.createNode({
          hostname: primaryHost,
          service: `http://127.0.0.1:${backendPort}`
        });
        ingressNode.items.splice(ingressNode.items.length - 1, 0, newRoute);
        changed = true;
      }

      // Also auto-fix any App Domains that were accidentally pointing to 3000
      try {
        const appsEngine = require('./apps_engine');
        const apps = appsEngine.getApps();
        apps.forEach(app => {
          let domain = app.customDomain || (app.subdomain + '.' + (app.baseDomain || config.baseDomain || 'lootops.me'));
          let found = ingressNode.items.find(i => i.has('hostname') && i.get('hostname') === domain);
          if (found) {
            let svc = found.get('service');
            if (svc && typeof svc === 'string' && svc.endsWith(':3000')) {
              found.set('service', `http://127.0.0.1:${backendPort}`);
              changed = true;
            }
          }
        });
      } catch (e) {}

      if (changed) {
        fs.writeFileSync(CONFIG_PATH, String(doc), 'utf8');
        console.log("Auto-fixed Cloudflare tunnel routes.");
        await restartTunnel().catch(() => {});
      }
    }
  } catch (e) {
    console.error("Failed to auto-fix tunnel config:", e);
  }
}

async function addRoute(hostname, port) {
  ensureConfigFile();
  const fileContent = fs.readFileSync(CONFIG_PATH, 'utf8');
  const doc = yaml.parseDocument(fileContent);
  const ingressNode = doc.get('ingress');

  if (!ingressNode || !ingressNode.items) {
    throw new Error("Ingress section missing or invalid in config");
  }

  const domains = ['lootops.me', 'subhan.tech', 'subhanh.com'];
  let sub = "";
  for (const d of domains) {
    if (hostname.endsWith('.' + d)) {
      sub = hostname.substring(0, hostname.length - d.length - 1);
      break;
    }
  }

  const hostnamesToAdd = sub ? domains.map(d => `${sub}.${d}`) : [hostname];

  for (const h of hostnamesToAdd) {
    // Check if route exists
    const exists = doc.toJSON().ingress.some(i => i.hostname === h);
    if (!exists) {
      const newRoute = doc.createNode({
        hostname: h,
        service: `http://127.0.0.1:${port}`
      });
      // Insert before the last item (which should be http_status:404)
      const len = ingressNode.items.length;
      ingressNode.items.splice(len - 1, 0, newRoute);
    }
  }

  validateConfig(doc);

  const newYaml = String(doc);

  // Backup before writing
  const backupPath = `${CONFIG_PATH}.backup_${Date.now()}`;
  fs.writeFileSync(backupPath, fileContent);
  fs.writeFileSync(CONFIG_PATH, newYaml);

  try {
    await restartTunnel();
  } catch (err) {
    throw new Error(`Config saved, but failed to restart tunnel. Error: ${err.message}`);
  }
}

async function deleteRoute(hostname) {
  ensureConfigFile();
  const fileContent = fs.readFileSync(CONFIG_PATH, 'utf8');
  const doc = yaml.parseDocument(fileContent);
  const ingressNode = doc.get('ingress');

  if (!ingressNode || !ingressNode.items) {
    throw new Error("Ingress section missing or invalid in config");
  }

  const domains = ['lootops.me', 'subhan.tech', 'subhanh.com'];
  let sub = "";
  for (const d of domains) {
    if (hostname.endsWith('.' + d)) {
      sub = hostname.substring(0, hostname.length - d.length - 1);
      break;
    }
  }

  const hostnamesToRemove = sub ? domains.map(d => `${sub}.${d}`) : [hostname];

  for (const h of hostnamesToRemove) {
    let indexToRemove = -1;
    const jsonIngress = doc.toJSON().ingress;
    for (let i = 0; i < jsonIngress.length; i++) {
      if (jsonIngress[i].hostname === h) {
        indexToRemove = i;
        break;
      }
    }
    if (indexToRemove !== -1) {
      ingressNode.items.splice(indexToRemove, 1);
    }
  }

  validateConfig(doc);

  const newYaml = String(doc);

  const backupPath = `${CONFIG_PATH}.backup_${Date.now()}`;
  fs.writeFileSync(backupPath, fileContent);
  fs.writeFileSync(CONFIG_PATH, newYaml);

  try {
    await restartTunnel();
  } catch (err) {
    throw new Error(`Config saved, but failed to restart tunnel. Error: ${err.message}`);
  }
}

function getRoutes() {
  const doc = readConfig();
  const json = doc.toJSON();
  return json.ingress || [];
}

async function restartTunnel() {
  return new Promise((resolve, reject) => {
    if (isWindows) {
      console.log("Mocking Cloudflare tunnel restart on Windows");
      setTimeout(resolve, 500);
      return;
    }

    // Try pm2 restart tunnel first
    exec("pm2 restart tunnel", (err) => {
      if (!err) return resolve();

      // Fallback: Try systemctl
      exec("sudo -n systemctl restart cloudflared", (err2) => {
        if (!err2) return resolve();
        console.warn("Could not restart cloudflared via pm2 or systemctl. Manual restart required.");
        reject(new Error("Failed to restart tunnel automatically (requires PM2 or passwordless sudo). Please run 'pm2 restart tunnel' manually."));
      });
    });
  });
}

function getTunnelCname() {
  try {
    const config = systemConfig.getSystemConfig();
    if (config.tunnel?.cname) return config.tunnel.cname;

    const doc = readConfig();
    const credFile = doc.toJSON()['credentials-file'];
    if (credFile) {
      const tunnelId = path.basename(credFile, '.json');
      if (tunnelId && tunnelId.length >= 30) {
        return `${tunnelId}.cfargotunnel.com`;
      }
    }
  } catch (e) {}
  return "tunnel.lootops.me";
}

async function setupTunnelConfig({ tunnelName, token, credentialsFile, backendHostname, backendPort = 5000, baseDomain }) {
  const config = systemConfig.getSystemConfig();
  const name = tunnelName || config.tunnel?.tunnelName || 'deploye';
  const credPath = credentialsFile || config.tunnel?.credentialsFile || findCredentialsFile();
  const host = backendHostname || config.backendHostname || 'storage.lootops.me';
  const port = backendPort || config.backendPort || 5000;

  // Build clean YAML configuration by merging with existing if present
  let newConfigDoc;
  if (fs.existsSync(CONFIG_PATH)) {
    const fileContent = fs.readFileSync(CONFIG_PATH, 'utf8');
    newConfigDoc = yaml.parseDocument(fileContent);
    newConfigDoc.set('tunnel', name);
    newConfigDoc.set('credentials-file', credPath);
    
    const ingressNode = newConfigDoc.get('ingress');
    if (ingressNode && ingressNode.items) {
      const domains = ['lootops.me', 'subhan.tech', 'subhanh.com'];
      let sub = "";
      for (const d of domains) {
        if (host.endsWith('.' + d)) {
          sub = host.substring(0, host.length - d.length - 1);
          break;
        }
      }
      const hostnamesToAdd = sub ? domains.map(d => `${sub}.${d}`) : [host];

      for (const h of hostnamesToAdd) {
        let found = false;
        ingressNode.items.forEach(item => {
          if (item.has('hostname') && item.get('hostname') === h) {
            item.set('service', `http://127.0.0.1:${port}`);
            found = true;
          }
        });
        if (!found) {
          const newRoute = newConfigDoc.createNode({
            hostname: h,
            service: `http://127.0.0.1:${port}`
          });
          const len = ingressNode.items.length;
          if (len > 0 && ingressNode.items[len - 1].has('service') && ingressNode.items[len - 1].get('service') === 'http_status:404') {
            ingressNode.items.splice(len - 1, 0, newRoute);
          } else {
            ingressNode.items.push(newRoute);
          }
        }
      }
    }
  } else {
    newConfigDoc = yaml.parseDocument(`tunnel: ${name}
credentials-file: ${credPath}

ingress:
  - hostname: ${host}
    service: http://127.0.0.1:${port}
  - service: http_status:404
`);
  }

  validateConfig(newConfigDoc);

  if (fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(`${CONFIG_PATH}.backup_${Date.now()}`, fs.readFileSync(CONFIG_PATH, 'utf8'));
  }
  fs.writeFileSync(CONFIG_PATH, String(newConfigDoc), 'utf8');

  // Update system configuration
  systemConfig.updateSystemConfig({
    backendHostname: host,
    backendPort: port,
    baseDomain: baseDomain || config.baseDomain,
    tunnel: {
      enabled: true,
      tunnelName: name,
      token: token || config.tunnel?.token || '',
      credentialsFile: credPath,
      cname: getTunnelCname()
    }
  });

  try {
    await restartTunnel();
  } catch (e) {
    console.warn("Tunnel restart warning during setup:", e.message);
  }

  return {
    success: true,
    cname: getTunnelCname(),
    configPath: CONFIG_PATH,
    routes: getRoutes()
  };
}

async function testTunnelConnection() {
  return new Promise((resolve) => {
    if (isWindows) {
      return resolve({
        installed: true,
        serviceRunning: true,
        configValid: true,
        cname: getTunnelCname(),
        routesCount: getRoutes().length,
        platform: 'win32 (mocked)'
      });
    }

    exec('which cloudflared', (err1, stdout1) => {
      const installed = !err1 && !!stdout1.trim();
      exec('pm2 jlist', (err2, stdout2) => {
        let pm2Running = false;
        try {
          const list = JSON.parse(stdout2);
          pm2Running = list.some(p => p.name === 'tunnel' && p.pm2_env?.status === 'online');
        } catch (e) {}

        let configValid = false;
        try {
          const doc = readConfig();
          validateConfig(doc);
          configValid = true;
        } catch (e) {}

        resolve({
          installed,
          serviceRunning: pm2Running,
          configValid,
          cname: getTunnelCname(),
          routesCount: getRoutes().length,
          platform: os.platform()
        });
      });
    });
  });
}

module.exports = {
  readConfig,
  validateConfig,
  addRoute,
  deleteRoute,
  getRoutes,
  restartTunnel,
  getTunnelCname,
  autoFixLocalhost,
  setupTunnelConfig,
  testTunnelConnection,
  CONFIG_PATH
};

