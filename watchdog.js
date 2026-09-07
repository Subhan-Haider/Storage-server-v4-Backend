const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const os = require("os");
const osUtils = require("os-utils");
const https = require("https");
const http = require("http");

const UPLOAD_PATH = process.env.UPLOAD_PATH || (os.platform() === 'win32' ? path.join(__dirname, '../uploads') : "/var/www/storage/uploads");
const WATCHDOG_LOG_PATH = path.join(UPLOAD_PATH, "watchdog_log.jsonl");
const WATCHDOG_STATE_PATH = path.join(UPLOAD_PATH, "watchdog_state.json");

// Default configuration
const DEFAULT_CONFIG = {
  enabled: true,
  pingTargets: ["1.1.1.1", "8.8.8.8", "9.9.9.9"],
  checkIntervalMs: 30000,
  services: ["docker", "nginx", "cloud-backend"],
  maxRecoveryAttempts: 5,
  rebootOnMaxFailures: true, // Changed from false to true to allow auto-reboot
  maxRebootsPerHour: 1,
  notificationWebhooks: {
    telegram: "",
    discord: process.env.DISCORD_WEBHOOK_URL || "",
    slack: ""
  }
};

let watchdogInterval = null;
let isChecking = false;

function readWatchdogState() {
  if (!fs.existsSync(WATCHDOG_STATE_PATH)) {
    return {
      config: DEFAULT_CONFIG,
      liveStatus: "Healthy",
      lastCheck: null,
      recoveryAttemptsToday: 0,
      totalReboots: 0,
      services: {},
      network: { internet: true, gateway: true, dns: true, latencyMs: 0 },
      stats: { cpu: 0, ram: 0, ramUsedGb: 0, ramTotalGb: 0, disk: 0, diskUsedGb: 0, diskTotalGb: 0, uptime: 0 }
    };
  }
  try {
    const data = JSON.parse(fs.readFileSync(WATCHDOG_STATE_PATH, "utf8"));
    if (!data.config) data.config = DEFAULT_CONFIG;
    if (!data.stats) data.stats = { cpu: 0, ram: 0, disk: 0 };
    return data;
  } catch (e) {
    console.error("Error reading watchdog state:", e);
    return { config: DEFAULT_CONFIG, liveStatus: "Healthy", services: {}, network: {}, stats: {} };
  }
}

function writeWatchdogState(state) {
  try {
    if (!fs.existsSync(UPLOAD_PATH)) fs.mkdirSync(UPLOAD_PATH, { recursive: true });
    fs.writeFileSync(WATCHDOG_STATE_PATH, JSON.stringify(state, null, 2));
  } catch (e) {
    console.error("Error writing watchdog state:", e);
  }
}

function appendLog(severity, category, action, message) {
  const logEntry = {
    timestamp: new Date().toISOString(),
    severity, // 'info' | 'warning' | 'critical' | 'success'
    category, // 'network' | 'service' | 'system' | 'backend' | 'manual'
    action,
    message,
  };
  try {
    if (!fs.existsSync(UPLOAD_PATH)) fs.mkdirSync(UPLOAD_PATH, { recursive: true });
    fs.appendFileSync(WATCHDOG_LOG_PATH, JSON.stringify(logEntry) + "\n");
  } catch (e) {
    console.error("Error writing watchdog log:", e);
  }

  // Trigger Discord notifications for critical and warning events
  if (severity === "critical" || severity === "warning") {
    const state = readWatchdogState();
    const webhookUrl = state.config?.notificationWebhooks?.discord;
    if (webhookUrl) {
      sendWebhookAlert(webhookUrl, `**[${severity.toUpperCase()}]** (${category}) - ${message}`, severity);
    }
  }
}

function sendWebhookAlert(webhookUrl, message, severity = "warning") {
  if (!webhookUrl || !webhookUrl.startsWith("http")) return;
  const color = severity === "critical" ? 16711680 : severity === "warning" ? 16753920 : 65280;
  const payload = JSON.stringify({
    embeds: [{
      title: `🛡️ LootOps Server Watchdog Alert`,
      description: message,
      color: color,
      timestamp: new Date().toISOString(),
      footer: { text: "LootOps Cloud Self-Healing Engine" }
    }]
  });

  try {
    const url = new URL(webhookUrl);
    const client = url.protocol === "https:" ? https : http;
    const req = client.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: url.pathname + url.search,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload)
      }
    }, () => {});
    req.on("error", (err) => console.error("[Watchdog Webhook] Error sending alert:", err.message));
    req.write(payload);
    req.end();
  } catch (err) {
    console.error("[Watchdog Webhook] Failed to dispatch webhook:", err.message);
  }
}

function execCommand(command) {
  return new Promise((resolve) => {
    exec(command, (error, stdout, stderr) => {
      if (error) {
        resolve({ success: false, output: stderr || error.message });
      } else {
        resolve({ success: true, output: stdout.trim() });
      }
    });
  });
}

async function checkInternet(targets = ["1.1.1.1", "8.8.8.8"]) {
  const isWindows = os.platform() === 'win32';
  for (const target of targets) {
    const startTime = Date.now();
    const pingCmd = isWindows ? `ping -n 1 -w 1500 ${target}` : `ping -c 1 -W 2 ${target}`;
    const res = await execCommand(pingCmd);
    if (res.success) {
      const latency = Date.now() - startTime;
      return { ok: true, latency };
    }
  }
  return { ok: false, latency: 0 };
}

async function checkServiceStatus(service) {
  const isWindows = os.platform() === 'win32';
  if (service === "cloud-backend") {
    const res = await execCommand("pm2 jlist");
    if (res.success) {
      try {
        const list = JSON.parse(res.output);
        const p = list.find(proc => proc.name === "cloud-backend");
        return p && p.pm2_env && p.pm2_env.status === "online";
      } catch {}
    }
    return true; // default to true if pm2 isn't parsable to avoid infinite loop
  }

  if (isWindows) return true; // Mock as online on Windows development for other linux services
  const res = await execCommand(`systemctl is-active ${service}`);
  return res.output === 'active';
}

async function restartService(service) {
  const isWindows = os.platform() === 'win32';
  if (service === "cloud-backend") {
    const res = await execCommand("pm2 restart cloud-backend");
    return res.success;
  }

  if (isWindows) return true;
  const res = await execCommand(`sudo systemctl restart ${service}`);
  return res.success;
}

async function performNetworkRecovery(state) {
  appendLog("critical", "network", "recovery_started", "Internet connection degraded/offline. Running automated recovery...");
  const isWindows = os.platform() === 'win32';
  
  if (isWindows) {
    appendLog("info", "network", "recovery_attempt", "Attempting interface restart on Windows environment");
    await execCommand("ipconfig /flushdns");
    await execCommand("ipconfig /release");
    await execCommand("ipconfig /renew");
    await new Promise(r => setTimeout(r, 4000));
    
    let stillOffline = !(await checkInternet(state.config.pingTargets)).ok;
    
    if (stillOffline) {
      appendLog("info", "network", "recovery_attempt_wifi", "Attempting to restart Wi-Fi adapter via netsh");
      await execCommand('netsh interface set interface "Wi-Fi" admin=disable');
      await new Promise(r => setTimeout(r, 2000));
      await execCommand('netsh interface set interface "Wi-Fi" admin=enable');
      
      await new Promise(r => setTimeout(r, 5000));
      stillOffline = !(await checkInternet(state.config.pingTargets)).ok;
      
      if (stillOffline) {
        appendLog("critical", "network", "restart_network_failed", "Network interface restart requires admin privileges or completely failed on Windows.");
      }
    }
    return;
  }

  await execCommand("sudo resolvectl flush-caches || sudo systemd-resolve --flush-caches");
  appendLog("warning", "network", "flush_dns", "Flushed system DNS resolver cache");
  
  await new Promise(r => setTimeout(r, 2000));
  const stillOffline = !(await checkInternet(state.config.pingTargets)).ok;
  
  if (stillOffline) {
    await execCommand("sudo systemctl restart systemd-networkd || sudo systemctl restart NetworkManager || sudo systemctl restart networking");
    appendLog("critical", "network", "restart_network", "Restarted host networking services");
  }
}

async function getStats() {
  return new Promise((resolve) => {
    osUtils.cpuUsage((cpuPercent) => {
      const ramTotal = os.totalmem();
      const ramFree = os.freemem();
      const ramUsed = ramTotal - ramFree;
      const ramPercent = (ramUsed / ramTotal) * 100;

      let diskPercent = 0;
      let diskTotalGb = 0;
      let diskUsedGb = 0;

      try {
        const stats = fs.statfsSync(UPLOAD_PATH);
        const totalBytes = stats.blocks * stats.bsize;
        const freeBytes = stats.bfree * stats.bsize;
        const usedBytes = totalBytes - freeBytes;
        diskTotalGb = parseFloat((totalBytes / (1024 * 1024 * 1024)).toFixed(2));
        diskUsedGb = parseFloat((usedBytes / (1024 * 1024 * 1024)).toFixed(2));
        diskPercent = parseFloat(((usedBytes / totalBytes) * 100).toFixed(1));
      } catch (e) {
        // Fallback if statfs is unavailable
      }

      resolve({
        cpu: parseFloat((cpuPercent * 100).toFixed(1)),
        ram: parseFloat(ramPercent.toFixed(1)),
        ramUsedGb: parseFloat((ramUsed / (1024 * 1024 * 1024)).toFixed(2)),
        ramTotalGb: parseFloat((ramTotal / (1024 * 1024 * 1024)).toFixed(2)),
        disk: diskPercent,
        diskUsedGb: diskUsedGb,
        diskTotalGb: diskTotalGb,
        uptime: os.uptime(),
        cores: os.cpus().length,
        loadAvg: os.loadavg()
      });
    });
  });
}

async function runWatchdogCycle(force = false) {
  if (isChecking && !force) return;
  isChecking = true;
  
  const state = readWatchdogState();
  if (!state.config.enabled && !force) {
    isChecking = false;
    return;
  }

  state.lastCheck = new Date().toISOString();
  let systemHealthy = true;
  
  // Reset daily attempts if a new day
  const todayDate = new Date().toISOString().split("T")[0];
  if (state.lastRecoveryDate !== todayDate) {
    state.recoveryAttemptsToday = 0;
    state.lastRecoveryDate = todayDate;
  }

  try {
    // 1. Check Internet Connectivity & Latency
    const { ok: internetOk, latency } = await checkInternet(state.config.pingTargets || ["1.1.1.1", "8.8.8.8"]);
    state.network = {
      internet: internetOk,
      gateway: true,
      dns: true,
      latencyMs: latency
    };
    
    if (!internetOk) {
      systemHealthy = false;
      state.liveStatus = "Critical";
      
      if (state.recoveryAttemptsToday < (state.config.maxRecoveryAttempts || 5)) {
        state.recoveryAttemptsToday += 1;
        await performNetworkRecovery(state);
        
        const reCheck = await checkInternet(state.config.pingTargets || []);
        if (reCheck.ok) {
          state.liveStatus = "Healthy";
          appendLog("success", "network", "recovery_success", `Internet restored after recovery actions (${reCheck.latency}ms latency).`);
        } else if (state.config.rebootOnMaxFailures) {
          appendLog("critical", "system", "auto_reboot", "Internet completely offline. Auto-reboot triggered.");
          if (os.platform() === 'win32') {
            execCommand("shutdown /r /t 0 /f /c \"Watchdog network recovery reboot\"");
          } else {
            execCommand("sudo reboot");
          }
        }
      } else {
        appendLog("critical", "network", "max_recovery_reached", "Internet offline. Max automated recovery attempts reached today.");
      }
    }

    // 2. Check Configured Services
    const services = state.config.services || ["docker", "nginx", "cloud-backend"];
    for (const service of services) {
      const isActive = await checkServiceStatus(service);
      state.services[service] = isActive;
      
      if (!isActive) {
        systemHealthy = false;
        
        if (state.recoveryAttemptsToday < (state.config.maxRecoveryAttempts || 5)) {
          state.recoveryAttemptsToday += 1;
          appendLog("warning", "service", "service_stopped", `Service "${service}" is down. Triggering automated restart...`);
          const restarted = await restartService(service);
          if (restarted) {
            appendLog("success", "service", "recovery_success", `Service "${service}" successfully restored and active.`);
            state.services[service] = true;
          } else {
            appendLog("critical", "service", "recovery_failed", `Failed to restart service "${service}". Manual intervention required.`);
          }
        } else {
          appendLog("critical", "service", "max_recovery_reached", `Service "${service}" is down. Max recovery attempts reached.`);
        }
      }
    }

    // 3. Monitor PM2 deployments and Self-Heal
    try {
      const res = await execCommand("pm2 jlist");
      let pm2List = [];
      if (res.success) {
        try { pm2List = JSON.parse(res.output); } catch(e) {}
      }

      // Check main backend self-heal
      const BACKEND_PM2_NAME = "cloud-backend";
      const backendProc = pm2List.find(p => p.name === BACKEND_PM2_NAME);
      if (backendProc && backendProc.pm2_env && backendProc.pm2_env.status !== "online") {
        systemHealthy = false;
        appendLog("critical", "backend", "backend_crashed", `Main backend process "${BACKEND_PM2_NAME}" is degraded/stopped! Auto-restarting via PM2...`);
        const restartRes = await execCommand(`pm2 restart ${BACKEND_PM2_NAME}`);
        if (restartRes.success) {
          appendLog("success", "backend", "backend_recovered", `Main backend "${BACKEND_PM2_NAME}" successfully restarted.`);
        }
      }
    } catch (e) {}

    // 4. System Resource Stats
    const stats = await getStats();
    state.stats = { ...state.stats, ...stats };

    // CPU/RAM Alert thresholding
    if (state.stats.cpu > 90) {
      systemHealthy = false;
      appendLog("warning", "system", "high_cpu", `CPU usage is critically high: ${state.stats.cpu}%`);
    }
    if (state.stats.ram > 90) {
      systemHealthy = false;
      appendLog("warning", "system", "high_ram", `RAM usage is critically high: ${state.stats.ram}% (${state.stats.ramUsedGb} GB / ${state.stats.ramTotalGb} GB)`);
    }

    if (systemHealthy) {
      state.liveStatus = "Healthy";
    } else if (state.liveStatus !== "Critical") {
      state.liveStatus = "Warning";
    }

  } catch (e) {
    console.error("Watchdog cycle error:", e);
  } finally {
    writeWatchdogState(state);
    isChecking = false;
  }
}

function startWatchdog() {
  const state = readWatchdogState();
  if (watchdogInterval) clearInterval(watchdogInterval);
  
  runWatchdogCycle();
  watchdogInterval = setInterval(runWatchdogCycle, state.config.checkIntervalMs || 30000);
  console.log(`[Watchdog] Engine active. Monitoring every ${(state.config.checkIntervalMs || 30000)/1000}s`);
}

function stopWatchdog() {
  if (watchdogInterval) clearInterval(watchdogInterval);
  watchdogInterval = null;
  console.log(`[Watchdog] Stopped.`);
}

function getWatchdogState() {
  return readWatchdogState();
}

function getWatchdogLogs(limit = 150) {
  if (!fs.existsSync(WATCHDOG_LOG_PATH)) return [];
  try {
    const lines = fs.readFileSync(WATCHDOG_LOG_PATH, "utf8").split("\n").filter(Boolean);
    return lines.slice(-limit).map(l => {
      try { return JSON.parse(l); } catch(e) { return null; }
    }).filter(Boolean).reverse();
  } catch (e) {
    return [];
  }
}

function clearWatchdogLogs() {
  try {
    if (fs.existsSync(WATCHDOG_LOG_PATH)) fs.writeFileSync(WATCHDOG_LOG_PATH, "");
    appendLog("info", "system", "logs_cleared", "Watchdog logs were cleared by administrator.");
    return true;
  } catch (e) {
    return false;
  }
}

function resetRecoveryCounters() {
  const state = readWatchdogState();
  state.recoveryAttemptsToday = 0;
  state.liveStatus = "Healthy";
  writeWatchdogState(state);
  appendLog("info", "system", "counters_reset", "Daily recovery attempt counter was manually reset.");
  return true;
}

module.exports = {
  startWatchdog,
  stopWatchdog,
  getWatchdogState,
  getWatchdogLogs,
  clearWatchdogLogs,
  resetRecoveryCounters,
  runWatchdogCycle,
  writeWatchdogState,
  sendWebhookAlert,
  appendLog
};
