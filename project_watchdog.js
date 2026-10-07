const fs = require('fs');
const path = require('path');
const http = require('http');

const UPLOAD_PATH = process.env.UPLOAD_PATH || (process.platform === 'win32' ? require('path').join(__dirname, '../uploads') : "/var/www/storage/uploads");
const DEPLOYMENTS_DIR = process.env.DEPLOYMENTS_DIR || (process.platform === 'win32' ? path.join(UPLOAD_PATH, "Websites") : "/var/www/storage/Websites");
const UPTIME_DIR = path.join(DEPLOYMENTS_DIR, "uptime");

if (!fs.existsSync(UPTIME_DIR)) {
  try {
    fs.mkdirSync(UPTIME_DIR, { recursive: true });
  } catch (e) {}
}

let intervalId = null;

function getUptimePath(projectId) {
  return path.join(UPTIME_DIR, `${projectId}.json`);
}

function readUptime(projectId) {
  const primaryPath = getUptimePath(projectId);
  if (fs.existsSync(primaryPath)) {
    try {
      return JSON.parse(fs.readFileSync(primaryPath, 'utf8'));
    } catch (e) {}
  }
  // Check legacy fallback locations
  const legacyInProject = path.join(DEPLOYMENTS_DIR, projectId, "uptime.json");
  if (fs.existsSync(legacyInProject)) {
    try {
      return JSON.parse(fs.readFileSync(legacyInProject, 'utf8'));
    } catch (e) {}
  }
  const legacyInUploads = path.join(UPLOAD_PATH, "deployments", projectId, "uptime.json");
  if (fs.existsSync(legacyInUploads)) {
    try {
      return JSON.parse(fs.readFileSync(legacyInUploads, 'utf8'));
    } catch (e) {}
  }
  return [];
}

function recordUptime(projectId, isUp, latency) {
  const uptimePath = getUptimePath(projectId);
  let uptimeData = readUptime(projectId);
  if (!Array.isArray(uptimeData)) uptimeData = [];

  uptimeData.push({
    timestamp: new Date().toISOString(),
    isUp: !!isUp,
    latency: typeof latency === 'number' ? Math.round(latency) : 0
  });

  // Keep last 1440 checks (24 hours at 1 minute intervals)
  if (uptimeData.length > 1440) {
    uptimeData = uptimeData.slice(-1440);
  }

  try {
    fs.writeFileSync(uptimePath, JSON.stringify(uptimeData, null, 2));
  } catch (e) {
    console.error(`[Project Watchdog] Failed to write uptime for ${projectId}:`, e.message);
  }

  return uptimeData;
}

async function pingProject(project) {
  return new Promise((resolve) => {
    if (!project || !project.port) {
      resolve({ up: false, latency: 0 });
      return;
    }

    const startTime = Date.now();
    const req = http.get({
      hostname: '127.0.0.1',
      port: project.port,
      path: '/',
      timeout: 5000,
      headers: {
        'User-Agent': 'LootOps-Watchdog/1.0'
      }
    }, (res) => {
      // Consume response stream to free memory
      res.resume();
      res.on('end', () => {
        const latency = Date.now() - startTime;
        // Any HTTP response < 500 indicates the process is active and answering requests
        const up = res.statusCode < 500;
        resolve({ up, latency });
      });
    });

    req.on('error', () => {
      resolve({ up: false, latency: 0 });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ up: false, latency: 0 });
    });
  });
}

async function pingAndRecord(projectId) {
  try {
    const deploymentEngine = require("./deployment_engine");
    const project = deploymentEngine.getProject(projectId);
    if (!project || project.status !== 'running') {
      return { up: false, latency: 0, history: readUptime(projectId) };
    }
    const result = await pingProject(project);
    const history = recordUptime(projectId, result.up, result.latency);
    return { up: result.up, latency: result.latency, history };
  } catch (e) {
    return { up: false, latency: 0, history: readUptime(projectId) };
  }
}

async function runWatchdogCycle() {
  try {
    const deploymentEngine = require("./deployment_engine");
    const getFn = deploymentEngine.getProjects || deploymentEngine.readProjects;
    const projects = typeof getFn === 'function' ? getFn() : [];
    if (!Array.isArray(projects)) return;

    for (const project of projects) {
      // Only monitor active running deployments (skip sleeping or stopped projects)
      if (project && project.id && project.status === 'running') {
        const result = await pingProject(project);
        const wasOnline = project.isOnline !== false;

        recordUptime(project.id, result.up, result.latency);

        if (result.up) {
          if (!wasOnline || project.isOnline === undefined) {
            deploymentEngine.updateProject(project.id, { isOnline: true });
            deploymentEngine.appendLog(project.id, `Project is back online and responding (${result.latency}ms).`, "success");

            try {
              const appsEngine = require("./apps_engine");
              appsEngine.dispatchAppNotification(project.id, "appRestored", {
                title: "🟢 Service Restored",
                description: `Project "${project.name || project.id}" is back online and responding normally (${result.latency}ms).`,
                severity: "success",
                fields: [
                  { name: "Port", value: `${project.port || "N/A"}`, inline: true },
                  { name: "Response Latency", value: `${result.latency}ms`, inline: true }
                ]
              }).catch(() => {});
            } catch (e) {}
          }
        } else {
          if (wasOnline) {
            deploymentEngine.updateProject(project.id, { isOnline: false });
            deploymentEngine.appendLog(project.id, `Project went offline! Uptime ping failed on port ${project.port}.`, "error");

            try {
              const appsEngine = require("./apps_engine");
              appsEngine.dispatchAppNotification(project.id, "appOutages", {
                title: "🔴 Service Outage Detected",
                description: `Project "${project.name || project.id}" is down! Port ${project.port} is not responding.`,
                severity: "critical",
                fields: [
                  { name: "Port", value: `${project.port || "N/A"}`, inline: true },
                  { name: "Status", value: "Unreachable", inline: true }
                ]
              }).catch(() => {});
            } catch (e) {}
          }
        }
      }
    }
  } catch (e) {
    console.error("[Project Watchdog] Error running watchdog cycle:", e);
  }
}

function startProjectWatchdog() {
  if (intervalId) clearInterval(intervalId);
  // Run every 60 seconds
  intervalId = setInterval(runWatchdogCycle, 60000);
  console.log("[Project Watchdog] Started monitoring deployed projects (60s interval).");

  // Run initial cycle after 5 seconds to let server boot complete
  setTimeout(runWatchdogCycle, 5000);
}

function stopProjectWatchdog() {
  if (intervalId) clearInterval(intervalId);
  console.log("[Project Watchdog] Stopped.");
}

module.exports = {
  startProjectWatchdog,
  stopProjectWatchdog,
  readUptime,
  recordUptime,
  pingProject,
  pingAndRecord
};
