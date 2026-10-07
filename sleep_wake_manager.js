const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const deploymentEngine = require('./deployment_engine');

// Map of port -> http.Server (temporary listeners while app is sleeping)
const sleepingListeners = new Map();
// Set of currently waking project IDs to prevent race conditions
const wakingProjects = new Set();
// Map of projectId -> last traffic timestamp in ms
const lastTrafficMap = new Map();

// Helper to execute commands with promise
function execPromise(cmd, cwd) {
  return new Promise((resolve, reject) => {
    exec(cmd, { cwd: cwd || process.cwd() }, (err, stdout, stderr) => {
      if (err) resolve({ success: false, error: stderr || err.message });
      else resolve({ success: true, output: stdout });
    });
  });
}

function getStorageUrl() {
  return process.env.NEXT_PUBLIC_API_URL || process.env.STORAGE_SERVER_URL || 'http://localhost:5000';
}

function generateWakeHtml(project) {
  const projName = project?.name || 'Project';
  const projId = project?.id || '';
  const storageUrl = getStorageUrl();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>💤 Waking up ${projName}...</title>
  <style>
    :root {
      --bg: #07090e;
      --card-bg: rgba(18, 24, 38, 0.75);
      --border: rgba(255, 255, 255, 0.1);
      --accent: #6366f1;
      --accent-glow: rgba(99, 102, 241, 0.35);
      --text: #f8fafc;
      --text-muted: #94a3b8;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body {
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
      background-image: 
        radial-gradient(at 0% 0%, rgba(99, 102, 241, 0.15) 0px, transparent 50%),
        radial-gradient(at 100% 100%, rgba(168, 85, 247, 0.12) 0px, transparent 50%);
    }
    .card {
      background: var(--card-bg);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      border: 1px solid var(--border);
      border-radius: 24px;
      padding: 2.5rem;
      width: 100%;
      max-width: 480px;
      text-align: center;
      box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5), 0 0 35px var(--accent-glow);
      animation: fadeIn 0.4s ease-out;
    }
    @keyframes fadeIn {
      from { opacity: 0; transform: translateY(12px) scale(0.98); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .icon-container {
      width: 80px;
      height: 80px;
      margin: 0 auto 1.5rem;
      border-radius: 20px;
      background: linear-gradient(135deg, rgba(99, 102, 241, 0.2), rgba(168, 85, 247, 0.2));
      border: 1px solid rgba(255, 255, 255, 0.15);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 2.5rem;
      animation: pulse 2s infinite ease-in-out;
      box-shadow: 0 0 20px var(--accent-glow);
    }
    @keyframes pulse {
      0%, 100% { transform: scale(1); opacity: 0.9; }
      50% { transform: scale(1.06); opacity: 1; box-shadow: 0 0 30px var(--accent-glow); }
    }
    h1 {
      font-size: 1.5rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      margin-bottom: 0.5rem;
    }
    p {
      color: var(--text-muted);
      font-size: 0.925rem;
      line-height: 1.5;
      margin-bottom: 1.75rem;
    }
    .progress-bar {
      height: 6px;
      background: rgba(255, 255, 255, 0.08);
      border-radius: 9999px;
      overflow: hidden;
      margin-bottom: 1.25rem;
      position: relative;
    }
    .progress-fill {
      height: 100%;
      width: 40%;
      background: linear-gradient(90deg, #6366f1, #a855f7, #ec4899);
      border-radius: 9999px;
      animation: loading 1.8s infinite ease-in-out;
    }
    @keyframes loading {
      0% { transform: translateX(-100%); width: 30%; }
      50% { width: 60%; }
      100% { transform: translateX(250%); width: 30%; }
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.35rem 0.85rem;
      border-radius: 9999px;
      background: rgba(99, 102, 241, 0.12);
      border: 1px solid rgba(99, 102, 241, 0.3);
      color: #818cf8;
      font-size: 0.775rem;
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    .status-text {
      font-size: 0.825rem;
      color: var(--text-muted);
      margin-top: 0.75rem;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.4rem;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #eab308;
      animation: blink 1s infinite alternate;
    }
    @keyframes blink { from { opacity: 0.4; } to { opacity: 1; } }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon-container">⚡</div>
    <h1>Waking up ${projName}...</h1>
    <p>This project was sleeping to conserve server RAM on this personal server. Starting up services now...</p>
    
    <div class="progress-bar">
      <div class="progress-fill"></div>
    </div>

    <div class="status-text">
      <div class="dot"></div>
      <span id="status-msg">Starting application process (PM2)...</span>
    </div>

    <div style="margin-top: 1.5rem;">
      <span class="badge">💤 RAM Saver Active</span>
    </div>
  </div>

  <script>
    const projectId = "${projId}";
    const storageUrl = "${storageUrl}";
    let attempts = 0;

    async function checkWakeStatus() {
      attempts++;
      try {
        const res = await fetch(storageUrl + '/api/deployments/wake-status/' + projectId);
        if (res.ok) {
          const data = await res.json();
          if (data.isAwake) {
            document.getElementById('status-msg').textContent = '✅ App is awake! Redirecting...';
            setTimeout(() => {
              window.location.reload();
            }, 100);
            return;
          }
        }
      } catch(e) {}

      // Fallback reload after ~4 seconds
      if (attempts >= 8) {
        window.location.reload();
        return;
      }

      setTimeout(checkWakeStatus, 500);
    }

    setTimeout(checkWakeStatus, 500);
  </script>
</body>
</html>`;
}

/**
 * Start a lightweight wake listener on a project's allocated port while the project is sleeping
 */
function startWakeListener(project) {
  const port = project.port;
  if (!port) return;

  // If already listening on this port, skip
  if (sleepingListeners.has(port)) return;

  try {
    const server = http.createServer(async (req, res) => {
      // Trigger wake in background
      wakeProject(project.id).catch(err => {
        console.error(`[Wake-on-Request] Failed to wake ${project.name}:`, err.message);
      });

      // If browser navigation, serve the wake splash HTML
      const accept = req.headers.accept || '';
      if (accept.includes('text/html')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Retry-After': '3'
        });
        res.end(generateWakeHtml(project));
      } else {
        // API / JSON request - tell client to retry in 2 seconds
        res.writeHead(503, {
          'Content-Type': 'application/json',
          'Retry-After': '2',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({
          status: 'waking',
          message: `Project ${project.name} is waking up from sleep. Please retry in 2 seconds.`,
          retryAfter: 2
        }));
      }
    });

    server.on('error', (err) => {
      console.warn(`[SleepWakeManager] Wake listener error on port ${port}:`, err.message);
      sleepingListeners.delete(port);
    });

    server.listen(port, '0.0.0.0', () => {
      console.log(`[SleepWakeManager] 💤 Wake listener listening on port ${port} for ${project.name} (${project.id})`);
      sleepingListeners.set(port, server);
    });
  } catch (err) {
    console.error(`[SleepWakeManager] Failed to bind wake listener on port ${port}:`, err.message);
  }
}

/**
 * Stop and close the temporary wake listener on a port
 */
function stopWakeListener(port) {
  if (!port) return Promise.resolve();
  const server = sleepingListeners.get(port);
  if (!server) return Promise.resolve();

  return new Promise((resolve) => {
    sleepingListeners.delete(port);
    server.close(() => {
      resolve();
    });
  });
}

/**
 * Put a project to sleep (stops process, saves RAM, binds wake listener)
 */
async function sleepProject(projectId, reason = "Inactivity timeout") {
  const project = deploymentEngine.getProject(projectId);
  if (!project) throw new Error("Project not found");
  if (project.status === "sleeping") return project;

  console.log(`[SleepWakeManager] 💤 Putting ${project.name} to sleep: ${reason}`);
  deploymentEngine.appendLog(projectId, `[Auto-Sleep] 💤 App put to sleep to save server RAM (${reason}). Listening for wake requests...`, "info");

  // Stop process via PM2 or Docker
  if (project.framework === "docker" || project.framework === "docker-compose") {
    await execPromise(`docker stop storage-project-${projectId}`);
  } else {
    await execPromise(`pm2 stop ${projectId}`);
  }

  // Update status to sleeping
  const updated = deploymentEngine.updateProject(projectId, {
    status: "sleeping",
    sleptAt: new Date().toISOString()
  });

  // Attach wake listener to project's port
  startWakeListener(updated);

  return updated;
}

/**
 * Wake a sleeping project (closes wake listener, restarts PM2/Docker, waits for healthy)
 */
async function wakeProject(projectId) {
  if (wakingProjects.has(projectId)) {
    return deploymentEngine.getProject(projectId);
  }
  wakingProjects.add(projectId);

  try {
    const project = deploymentEngine.getProject(projectId);
    if (!project) throw new Error("Project not found");
    if (project.status === "running") {
      wakingProjects.delete(projectId);
      return project;
    }

    console.log(`[SleepWakeManager] ⚡ Waking up project: ${project.name} (${projectId})...`);
    deploymentEngine.appendLog(projectId, `[Wake-on-Request] ⚡ Incoming request detected. Waking up application...`, "info");

    // 1. Release the temporary wake listener on the port
    await stopWakeListener(project.port);

    // 2. Start project process
    const liveWorkingDir = path.join(deploymentEngine.APPS_DIR, projectId, project.rootDir || "");
    if (project.framework === "docker" || project.framework === "docker-compose") {
      await execPromise(`docker start storage-project-${projectId}`);
    } else {
      // First try pm2 restart; if not found, start ecosystem
      const res = await execPromise(`pm2 restart ${projectId}`, liveWorkingDir);
      if (!res.success) {
        await execPromise(`pm2 start ecosystem.config.cjs`, liveWorkingDir);
      }
    }

    // 3. Wait for app to become healthy on port (up to 15 seconds)
    const port = project.port;
    if (port) {
      const startTime = Date.now();
      let healthy = false;
      while (Date.now() - startTime < 15000) {
        healthy = await new Promise(resolve => {
          const req = http.get(`http://127.0.0.1:${port}`, (res) => {
            res.on('data', () => {});
            resolve(true);
          });
          req.on('error', () => resolve(false));
          req.setTimeout(500, () => { req.destroy(); resolve(false); });
        });
        if (healthy) break;
        await new Promise(r => setTimeout(r, 200));
      }
    }

    // 4. Update status to running
    const updated = deploymentEngine.updateProject(projectId, {
      status: "running",
      lastTrafficAt: new Date().toISOString()
    });

    touchTraffic(projectId);
    deploymentEngine.appendLog(projectId, `[Wake-on-Request] 🟢 App successfully awakened and responding!`, "success");
    wakingProjects.delete(projectId);
    return updated;

  } catch (err) {
    wakingProjects.delete(projectId);
    console.error(`[SleepWakeManager] Error waking project ${projectId}:`, err);
    throw err;
  }
}

/**
 * Record traffic timestamp for a project to reset the idle countdown
 */
function touchTraffic(projectId) {
  if (!projectId) return;
  lastTrafficMap.set(projectId, Date.now());
  
  // Also touch .last_traffic in project dir if exists
  try {
    const project = deploymentEngine.getProject(projectId);
    if (project) {
      const dir = path.join(deploymentEngine.APPS_DIR, projectId, project.rootDir || "");
      if (fs.existsSync(dir)) {
        fs.writeFileSync(path.join(dir, '.last_traffic'), String(Date.now()));
      }
    }
  } catch(e) {}
}

/**
 * Check running projects for inactivity and sleep them if idle
 */
async function checkIdleCycle() {
  try {
    // 1. Check if Auto-Sleep is disabled fleet-wide in Global Settings
    const globalSettings = deploymentEngine.readGlobalSettings();
    if (globalSettings.autoSleep === false) {
      return; // Fleet-wide Auto-Sleep is completely disabled!
    }

    const projects = deploymentEngine.readProjects();
    const now = Date.now();

    for (const project of projects) {
      // Only sleep projects that are running
      if (project.status !== "running") continue;

      // Check if auto-sleep is disabled for this project
      // Default: true (RAM saver enabled by default for personal server)
      if (project.autoSleep === false) continue;

      // Inactivity timeout in minutes (default: project setting or global default or 30 minutes)
      const timeoutMinutes = Number(project.autoSleepMinutes) || Number(globalSettings.defaultAutoSleepMinutes) || 30;
      const timeoutMs = timeoutMinutes * 60 * 1000;

      // Check in-memory traffic map
      let lastActivity = lastTrafficMap.get(project.id) || 0;

      // Also check on-disk .last_traffic file
      if (!lastActivity) {
        try {
          const dir = path.join(deploymentEngine.APPS_DIR, project.id, project.rootDir || "");
          const trafficFile = path.join(dir, '.last_traffic');
          if (fs.existsSync(trafficFile)) {
            lastActivity = parseInt(fs.readFileSync(trafficFile, 'utf8'), 10) || 0;
          }
        } catch(e) {}
      }

      // Fall back to project's lastDeployment or updatedAt or createdAt
      if (!lastActivity) {
        lastActivity = new Date(project.lastDeployment || project.updatedAt || project.createdAt).getTime() || 0;
      }

      const idleDuration = now - lastActivity;
      if (idleDuration >= timeoutMs) {
        const idleMins = Math.round(idleDuration / 60000);
        await sleepProject(project.id, `Inactive for ${idleMins} minutes (timeout: ${timeoutMinutes}m)`);
      }
    }
  } catch (err) {
    console.error("[SleepWakeManager] Idle cycle check error:", err.message);
  }
}

/**
 * Wake all currently sleeping projects
 */
async function wakeAllSleepingProjects() {
  const projects = deploymentEngine.readProjects();
  const sleeping = projects.filter(p => p.status === "sleeping");
  console.log(`[SleepWakeManager] ⚡ Waking up all sleeping projects (${sleeping.length})...`);
  const results = [];
  for (const p of sleeping) {
    try {
      await wakeProject(p.id);
      results.push({ id: p.id, name: p.name, success: true });
    } catch (e) {
      results.push({ id: p.id, name: p.name, success: false, error: e.message });
    }
  }
  return { wokenCount: results.filter(r => r.success).length, total: sleeping.length, results };
}

/**
 * Put all currently running projects to sleep
 */
async function sleepAllRunningProjects() {
  const projects = deploymentEngine.readProjects();
  const running = projects.filter(p => p.status === "running");
  console.log(`[SleepWakeManager] 💤 Putting all running projects to sleep (${running.length})...`);
  const results = [];
  for (const p of running) {
    try {
      await sleepProject(p.id, "Fleet-wide manual sleep");
      results.push({ id: p.id, name: p.name, success: true });
    } catch (e) {
      results.push({ id: p.id, name: p.name, success: false, error: e.message });
    }
  }
  return { sleptCount: results.filter(r => r.success).length, total: running.length, results };
}

/**
 * Initialize on server start: attaches wake listeners to all sleeping projects
 */
function initSleepWakeManager() {
  try {
    const projects = deploymentEngine.readProjects();
    for (const project of projects) {
      if (project.status === "sleeping" && project.port) {
        startWakeListener(project);
      }
    }
  } catch (e) {
    console.warn("[SleepWakeManager] Init error:", e.message);
  }

  // Delay the first idle cycle check by 3 minutes (180s) after startup.
  const STARTUP_GRACE_MS = 3 * 60 * 1000; // 3 minutes
  setTimeout(() => {
    checkIdleCycle(); // first check after grace period
    setInterval(checkIdleCycle, 60000); // then every 60s
  }, STARTUP_GRACE_MS);

  const globalSettings = deploymentEngine.readGlobalSettings();
  if (globalSettings.autoSleep === false) {
    console.log("[SleepWakeManager] 💤 Fleet-wide Auto-Sleep is DISABLED (apps run 24/7).");
  } else {
    console.log("[SleepWakeManager] 💤 Auto-Sleep / Wake-on-Request manager initialized (RAM Saver active). First idle check in 3 minutes.");
  }
}

module.exports = {
  sleepProject,
  wakeProject,
  touchTraffic,
  checkIdleCycle,
  initSleepWakeManager,
  startWakeListener,
  stopWakeListener,
  generateWakeHtml,
  wakeAllSleepingProjects,
  sleepAllRunningProjects
};
