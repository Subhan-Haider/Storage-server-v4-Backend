const fs = require("fs");
const path = require("path");
// SYNCTOOL-FORCE-UPDATE: This comment forces the file to be synced to the backend repo.
const { exec, spawn } = require("child_process");
const os = require("os");
const crypto = require("crypto");

const isWindows = os.platform() === 'win32';

// Cross-platform helpers
function rmrf(dirPath) {
  if (fs.existsSync(dirPath)) {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
}

function cpr(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.cpSync(src, dest, { recursive: true });
}

const UPLOAD_PATH = process.env.UPLOAD_PATH || "/var/www/storage/uploads";
const DEPLOYMENTS_DIR = process.env.DEPLOYMENTS_DIR || (isWindows ? path.join(UPLOAD_PATH, "Websites") : "/var/www/storage/Websites");
const PROJECTS_DB_PATH = path.join(DEPLOYMENTS_DIR, "projects.json");
const GLOBAL_SETTINGS_PATH = path.join(DEPLOYMENTS_DIR, "global_settings.json");
const LOGS_DIR = path.join(DEPLOYMENTS_DIR, "logs");
const BACKUPS_DIR = path.join(DEPLOYMENTS_DIR, "backups");
const APPS_DIR = process.env.WEBSITES_PATH || "/var/www/storage/Websites";

const DEFAULT_GLOBAL_SETTINGS = {
  defaultBaseDomain: "subhan.tech",
  defaultRuntime: "node",
  defaultNodeVersion: "20",
  defaultPortRangeStart: 3000,
  defaultPortRangeEnd: 4999,
  autoDeployOnPush: true,
  autoRestartOnCrash: true,
  buildTimeoutMinutes: 10,
  globalEnv: {
    NODE_ENV: "production"
  },
  notifications: {
    discordWebhook: "",
    notifyOnSuccess: true,
    notifyOnFailure: true,
    notifyOnCrash: true
  }
};

function readGlobalSettings() {
  if (!fs.existsSync(GLOBAL_SETTINGS_PATH)) {
    return DEFAULT_GLOBAL_SETTINGS;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(GLOBAL_SETTINGS_PATH, "utf8"));
    return {
      ...DEFAULT_GLOBAL_SETTINGS,
      ...raw,
      globalEnv: { ...DEFAULT_GLOBAL_SETTINGS.globalEnv, ...(raw.globalEnv || {}) },
      notifications: { ...DEFAULT_GLOBAL_SETTINGS.notifications, ...(raw.notifications || {}) }
    };
  } catch (e) {
    return DEFAULT_GLOBAL_SETTINGS;
  }
}

function writeGlobalSettings(settings) {
  fs.writeFileSync(GLOBAL_SETTINGS_PATH, JSON.stringify(settings, null, 2));
  return settings;
}

// Ensure directories exist
if (!fs.existsSync(DEPLOYMENTS_DIR)) fs.mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR, { recursive: true });
if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });
if (!fs.existsSync(APPS_DIR)) fs.mkdirSync(APPS_DIR, { recursive: true });

function readProjects() {
  if (!fs.existsSync(PROJECTS_DB_PATH)) return [];
  try {
    const projects = JSON.parse(fs.readFileSync(PROJECTS_DB_PATH, "utf8"));
    // Automatic migration to multiple domains
    projects.forEach(p => {
      if (!Array.isArray(p.domains)) {
        p.domains = p.domains ? [p.domains] : (p.domain ? [p.domain] : []);
        delete p.domain;
      }
    });
    return projects;
  } catch (e) {
    return [];
  }
}

function writeProjects(projects) {
  fs.writeFileSync(PROJECTS_DB_PATH, JSON.stringify(projects, null, 2));
}

function getProject(id) {
  return readProjects().find(p => p.id === id);
}

function updateProject(id, updates) {
  const projects = readProjects();
  const idx = projects.findIndex(p => p.id === id);
  if (idx !== -1) {
    projects[idx] = { ...projects[idx], ...updates, updatedAt: new Date().toISOString() };
    writeProjects(projects);
    return projects[idx];
  }
  return null;
}

function deleteProject(id) {
  const projects = readProjects();
  const newProjects = projects.filter(p => p.id !== id);
  writeProjects(newProjects);
}
function generateProjectId(name, projects) {
  if (!name) return crypto.randomUUID();
  const baseId = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
  if (!baseId) return crypto.randomUUID();
  let id = baseId;
  let counter = 1;
  while (projects.find(p => p.id === id)) {
    id = `${baseId}-${counter}`;
    counter++;
  }
  return id;
}

function generateAutoDomain(nameOrId, projects, baseDomain) {
  const cleanBase = (baseDomain || "subhan.tech").toLowerCase().trim().replace(/^\./, '');
  const slug = (nameOrId || "app")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') || "app";
  
  let candidate = `${slug}.${cleanBase}`;
  let counter = 1;
  
  const isDomainTaken = (d) => {
    return projects.some(p => {
      if (Array.isArray(p.domains) && p.domains.some(dom => dom && dom.toLowerCase() === d.toLowerCase())) return true;
      if (p.domain && p.domain.toLowerCase() === d.toLowerCase()) return true;
      return false;
    });
  };

  while (isDomainTaken(candidate)) {
    candidate = `${slug}-${counter}.${cleanBase}`;
    counter++;
  }
  return candidate;
}

function createProject(data) {
  const projects = readProjects();
  const id = generateProjectId(data.name, projects);
  const globalSettings = readGlobalSettings();
  const baseDomain = globalSettings.defaultBaseDomain || "subhan.tech";

  let initialDomains = Array.isArray(data.domains) 
    ? data.domains.map(d => typeof d === 'string' ? d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim() : d).filter(Boolean)
    : (data.domain ? [data.domain.replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim()] : []);

  // If no domains provided, automatically assign a unique subdomain!
  if (initialDomains.length === 0) {
    const autoDomain = generateAutoDomain(data.name || id, projects, baseDomain);
    initialDomains = [autoDomain];
  }

  const newProject = {
    id,
    name: data.name,
    description: data.description || "",
    repository: data.repository,
    branch: data.branch || "main",
    runtime: data.runtime || "node",
    framework: data.framework || "unknown",
    domains: initialDomains,
    status: "idle", // idle, building, running, failed, stopped
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastDeployment: null,
    env: data.env || {},
    port: null,
    rootDir: data.rootDir || "",
    installCmd: data.installCmd || "",
    buildCmd: data.buildCmd || "",
    startCmd: data.startCmd || "",
    rawContent: data.rawContent || "",
    autoSleep: data.autoSleep !== undefined ? data.autoSleep : true,
    autoSleepMinutes: data.autoSleepMinutes !== undefined ? Number(data.autoSleepMinutes) : 30,
    owner: data.owner || null,
    ownerId: data.ownerId || null
  };
  projects.push(newProject);
  writeProjects(projects);
  return newProject;
}

function appendLog(projectId, message, type = "info") {
  const logFile = path.join(LOGS_DIR, `${projectId}.log`);
  const logLine = `[${new Date().toISOString()}] [${type.toUpperCase()}] ${message}\n`;
  try {
    fs.appendFileSync(logFile, logLine);
  } catch(e) {}
}

async function findFreePort(start = 10000, end = 20000) {
  const net = require("net");
  
  // First, get all ports currently assigned to any project (running or stopped)
  const projects = readProjects();
  const assignedPorts = new Set(projects.map(p => p.port).filter(Boolean));

  const isPortFree = (port) => new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.on('error', () => resolve(false));
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
  });

  for (let port = start; port <= end; port++) {
    if (assignedPorts.has(port)) continue; // Skip ports assigned to stopped projects
    if (await isPortFree(port)) {
      return port;
    }
  }
  throw new Error("No free ports available");
}

async function checkPortAvailability(port) {
  const net = require("net");
  const projects = readProjects();
  const assignedPorts = new Set(projects.map(p => Number(p.port)).filter(Boolean));
  
  if (assignedPorts.has(Number(port))) return false;
  
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.on('error', () => resolve(false));
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
  });
}

function autoFixProjectPorts(workingDir, allocatedPort, projectId) {
  const fixedFiles = [];
  if (!fs.existsSync(workingDir)) return fixedFiles;

  const scanDirs = [workingDir];
  const commonSubdirs = ["src", "server", "backend", "api", "app", "lib", "bin", "routes", "dist", "build"];
  for (const sub of commonSubdirs) {
    const full = path.join(workingDir, sub);
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
      scanDirs.push(full);
    }
  }

  // File patterns to check
  const jsExtensions = [".js", ".cjs", ".mjs", ".ts", ".jsx", ".tsx"];
  const pyExtensions = [".py"];

  for (const dir of scanDirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch (e) {
      continue;
    }

    for (const file of entries) {
      const fullPath = path.join(dir, file);
      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch (e) {
        continue;
      }
      if (!stat.isFile()) continue;

      const ext = path.extname(file).toLowerCase();
      const relPath = path.relative(workingDir, fullPath).replace(/\\/g, '/');

      // Skip node_modules and .git
      if (relPath.includes("node_modules") || relPath.includes(".git") || relPath.includes(".next")) continue;

      // 1. Check JavaScript / TypeScript server files (e.g. server.js, index.js, app.js, etc.)
      if (jsExtensions.includes(ext)) {
        try {
          let content = fs.readFileSync(fullPath, "utf8");
          let modified = false;

          // Pattern A: app.listen(3000) or server.listen(8080) or .listen(5000, ...) with optional host
          const listenRegex = /(\.listen\s*\(\s*)([0-9]{4,5})(\s*,\s*['"`](?:localhost|127\.0\.0\.1)['"`])?(\s*[\),])/g;
          if (listenRegex.test(content)) {
            content = content.replace(listenRegex, (match, prefix, pNum, hostPart, suffix) => {
              const newHost = hostPart ? ", '0.0.0.0'" : "";
              return `${prefix}process.env.PORT || ${pNum}${newHost}${suffix}`;
            });
            modified = true;
          }

          // Pattern B: const PORT = 3000; or const port = 8080; or let port = 5000;
          const portAssignRegex = /(const|let|var)\s+([pP][oO][rR][tT]|PORT)\s*=\s*([0-9]{4,5})\s*;/g;
          if (portAssignRegex.test(content)) {
            content = content.replace(portAssignRegex, `$1 $2 = process.env.PORT || $3;`);
            modified = true;
          }

          // Pattern C: { port: 3000 } in fastify or object configs
          const objPortRegex = /([{\s,](?:port|PORT)\s*:\s*)([0-9]{4,5})([\s,}])/g;
          if (objPortRegex.test(content)) {
            content = content.replace(objPortRegex, `$1(process.env.PORT ? parseInt(process.env.PORT, 10) : $2)$3`);
            modified = true;
          }

          // Pattern D: socket.io or WebSocket servers: socket.io(3000) or new WebSocket.Server({ port: 8080 })
          const socketRegex = /(socket\.io\s*\(\s*)([0-9]{4,5})(\s*\))/g;
          if (socketRegex.test(content)) {
            content = content.replace(socketRegex, `$1process.env.PORT || $2$3`);
            modified = true;
          }

          // Pattern E: host binding fixes ('127.0.0.1' or 'localhost' to '0.0.0.0' inside listen calls)
          const hostOnlyRegex = /(\.listen\s*\([^)]*?['"`])(127\.0\.0\.1|localhost)(['"`])/g;
          if (hostOnlyRegex.test(content)) {
            content = content.replace(hostOnlyRegex, `$10.0.0.0$3`);
            modified = true;
          }

          if (modified) {
            fs.writeFileSync(fullPath, content, "utf8");
            fixedFiles.push(relPath);
            if (projectId) {
              appendLog(projectId, `[Auto-Fix Port] Patched hardcoded port in ${relPath} to use process.env.PORT & 0.0.0.0`, "info");
            }
          }
        } catch (e) {}
      }

      // 2. Check Python files (e.g. app.py, main.py, etc.)
      if (pyExtensions.includes(ext)) {
        try {
          let content = fs.readFileSync(fullPath, "utf8");
          let modified = false;

          // Flask / generic: app.run(port=5000) or app.run(host='0.0.0.0', port=5000)
          const pyRunRegex = /(app\.run\s*\([^)]*?port\s*=\s*)([0-9]{4,5})([^)]*?\))/g;
          if (pyRunRegex.test(content)) {
            if (!content.includes("import os")) {
              content = "import os\n" + content;
            }
            content = content.replace(pyRunRegex, `$1int(os.environ.get("PORT", $2))$3`);
            modified = true;
          }

          // Uvicorn: uvicorn.run(..., port=8000)
          const uvicornRegex = /(uvicorn\.run\s*\([^)]*?port\s*=\s*)([0-9]{4,5})([^)]*?\))/g;
          if (uvicornRegex.test(content)) {
            if (!content.includes("import os")) {
              content = "import os\n" + content;
            }
            content = content.replace(uvicornRegex, `$1int(os.environ.get("PORT", $2))$3`);
            modified = true;
          }

          // Python host binding fix to 0.0.0.0
          const pyHostRegex = /(host\s*=\s*['"`])(127\.0\.0\.1|localhost)(['"`])/g;
          if (pyHostRegex.test(content)) {
            content = content.replace(pyHostRegex, `$10.0.0.0$3`);
            modified = true;
          }

          if (modified) {
            fs.writeFileSync(fullPath, content, "utf8");
            fixedFiles.push(relPath);
            if (projectId) {
              appendLog(projectId, `[Auto-Fix Port] Patched hardcoded port in Python file ${relPath} to use os.environ.get("PORT")`, "info");
            }
          }
        } catch (e) {}
      }

      // 3. Check package.json scripts
      if (file === "package.json") {
        try {
          const pkgStr = fs.readFileSync(fullPath, "utf8");
          const pkg = JSON.parse(pkgStr);
          let modified = false;
          if (pkg.scripts) {
            for (const scriptKey of Object.keys(pkg.scripts)) {
              let scriptVal = pkg.scripts[scriptKey];
              if (typeof scriptVal === "string") {
                if (scriptVal.match(/(?:-p|--port)\s+[0-9]{4,5}/)) {
                  scriptVal = scriptVal.replace(/(-p|--port)\s+([0-9]{4,5})/g, `$1 ${allocatedPort || '$PORT'}`);
                  pkg.scripts[scriptKey] = scriptVal;
                  modified = true;
                }
              }
            }
          }
          if (modified) {
            fs.writeFileSync(fullPath, JSON.stringify(pkg, null, 2), "utf8");
            fixedFiles.push("package.json");
            if (projectId) {
              appendLog(projectId, `[Auto-Fix Port] Updated package.json script ports to dynamic port ${allocatedPort}`, "info");
            }
          }
        } catch (e) {}
      }
    }
  }

  return fixedFiles;
}

async function executeCommand(command, cwd, projectId, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    appendLog(projectId, `Executing: ${command}`, "cmd");
    const child = spawn(command, { 
      cwd, 
      shell: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv }
    });
    
    child.stdout.on("data", (data) => {
      fs.appendFileSync(path.join(LOGS_DIR, `${projectId}.log`), data.toString());
    });
    
    child.stderr.on("data", (data) => {
      fs.appendFileSync(path.join(LOGS_DIR, `${projectId}.log`), data.toString());
    });

    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Command failed with code ${code}`));
    });
  });
}

// Helper to extract just the base repository URL in case user pasted a /blob/ or /tree/ link
function sanitizeRepoUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes('github.com') || parsed.hostname.includes('gitlab.com')) {
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length >= 2) {
        // Strip .git if present to normalize, we can append it later or leave as is (git clone works without it)
        let repo = parts[1];
        if (repo.endsWith('.git')) repo = repo.slice(0, -4);
        parsed.pathname = `/${parts[0]}/${repo}`;
        return parsed.toString();
      }
    }
  } catch (e) {}
  return url;
}

const NODE_BUILTIN_MODULES = new Set([
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console",
  "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain",
  "events", "fs", "fs/promises", "http", "http2", "https", "inspector",
  "module", "net", "os", "path", "perf_hooks", "process", "punycode",
  "querystring", "readline", "repl", "stream", "stream/promises",
  "string_decoder", "timers", "timers/promises", "tls", "trace_events",
  "tty", "url", "util", "v8", "vm", "wasi", "worker_threads", "zlib"
]);

function extractNodeDependencies(codeString) {
  const deps = {};
  if (!codeString || typeof codeString !== "string") return deps;

  // match require('package') or require("package")
  const requireRegex = /require\s*\(\s*['"]([^'"\/\\]+|@[^'"\/\\]+\/[^'"\/\\]+)['"]/g;
  let m;
  while ((m = requireRegex.exec(codeString)) !== null) {
    const pkgName = m[1];
    if (!NODE_BUILTIN_MODULES.has(pkgName) && !pkgName.startsWith(".") && !pkgName.startsWith("/")) {
      deps[pkgName] = "latest";
    }
  }
  // match import ... from 'package'
  const importRegex = /(?:import\s+.*?from\s+|import\s*)\s*['"]([^'"\/\\]+|@[^'"\/\\]+\/[^'"\/\\]+)['"]/g;
  while ((m = importRegex.exec(codeString)) !== null) {
    const pkgName = m[1];
    if (!NODE_BUILTIN_MODULES.has(pkgName) && !pkgName.startsWith(".") && !pkgName.startsWith("/")) {
      deps[pkgName] = "latest";
    }
  }
  return deps;
}

function findNodeServerEntry(dirPath) {
  const candidates = [
    "server.js", "app.js", "server.cjs", "server.mjs", "main.js", "index.js",
    path.join("src", "server.js"), path.join("src", "app.js"), path.join("src", "index.js"),
    path.join("backend", "server.js"), path.join("backend", "index.js"), path.join("backend", "app.js")
  ];
  for (const rel of candidates) {
    const full = path.join(dirPath, rel);
    if (fs.existsSync(full)) {
      try {
        if (fs.statSync(full).isFile()) {
          return rel.replace(/\\/g, '/');
        }
      } catch(e) {}
    }
  }
  return null;
}

async function detectFramework(projectPath) {
  if (fs.existsSync(path.join(projectPath, "docker-compose.yml")) || fs.existsSync(path.join(projectPath, "docker-compose.yaml"))) {
    return "docker-compose";
  }
  if (fs.existsSync(path.join(projectPath, "Dockerfile"))) {
    return "docker";
  }
  const pkgPath = path.join(projectPath, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      if (deps.next) return "nextjs";
      if (deps.astro) return "astro";
      if (deps.react || deps["react-dom"]) return "react";
      if (deps.vue) return "vue";
      if (deps.express) return "express";
      if (deps.vite) return "vite";
      return "node";
    } catch (e) {}
  }
  // Python check
  if (fs.existsSync(path.join(projectPath, "requirements.txt")) || fs.existsSync(path.join(projectPath, "manage.py"))) {
    return "python";
  }

  // Node.js server check without package.json (e.g. HTML + server.js or app.js)
  const nodeEntry = findNodeServerEntry(projectPath);
  if (nodeEntry) {
    try {
      const entryContent = fs.readFileSync(path.join(projectPath, nodeEntry), "utf8");
      if (entryContent.includes("express") || entryContent.includes("require('express')") || entryContent.includes('require("express")')) {
        return "express";
      }
    } catch(e) {}
    return "node";
  }

  return "static";
}

// Cloudflare integration replaces Nginx
const cloudflareManager = require('./cloudflare_manager');

function getDockerExposePort(workingDir) {
  const dockerfilePath = path.join(workingDir, "Dockerfile");
  if (fs.existsSync(dockerfilePath)) {
    try {
      const content = fs.readFileSync(dockerfilePath, "utf8");
      const match = content.match(/^\s*EXPOSE\s+(\d+)/im);
      if (match) {
        return parseInt(match[1], 10);
      }
    } catch (e) {}
  }
  return 80; // default fallback
}

const activeDeployments = new Set();

async function deployProject(projectId) {
  if (activeDeployments.has(projectId)) {
    throw new Error("A deployment is already in progress for this project.");
  }
  activeDeployments.add(projectId);

  const project = getProject(projectId);
  if (!project) {
    activeDeployments.delete(projectId);
    throw new Error("Project not found");
  }

  try {
    updateProject(projectId, { status: "building" });
    appendLog(projectId, `Starting deployment for ${project.name}...`, "info");

    const projectDir = path.join(APPS_DIR, projectId);
    const tempDir = path.join(APPS_DIR, `${projectId}_temp`);
    
    // Ensure clean temp dir
    try { rmrf(tempDir); } catch(e) {}
    
    // If project already exists, copy to temp dir to speed up clone/pull
    if (fs.existsSync(projectDir)) {
      appendLog(projectId, `Copying existing project to temporary build directory...`, "info");
      cpr(projectDir, tempDir);
    }

    // 1. Fetch Source Code (Git Clone/Pull OR Raw Content)
    let repoUrl = sanitizeRepoUrl(project.repository);
    const githubIntegrations = require('./github_integrations');
    const token = githubIntegrations.getGithubToken();
    let cloneUrl = repoUrl;
    if (token && cloneUrl.includes("github.com") && !cloneUrl.includes("@")) {
      cloneUrl = cloneUrl.replace("https://github.com/", `https://${token}@github.com/`);
    }

    if (project.repository === "raw") {
      appendLog(projectId, `Creating raw static deployment...`, "info");
      fs.mkdirSync(tempDir, { recursive: true });
      if (!fs.existsSync(path.join(tempDir, "index.html"))) {
        fs.writeFileSync(path.join(tempDir, "index.html"), project.rawContent || "<h1>Hello World</h1>");
      } else {
        const onDisk = fs.readFileSync(path.join(tempDir, "index.html"), "utf8");
        if (project.rawContent !== onDisk) {
          updateProject(projectId, { rawContent: onDisk });
          project.rawContent = onDisk;
        }
      }
    } else {
      if (!fs.existsSync(path.join(tempDir, ".git"))) {
        appendLog(projectId, `Cloning repository: ${repoUrl}...`, "info");
        try {
          await executeCommand(`git clone -b ${project.branch} ${cloneUrl} ${projectId}_temp`, APPS_DIR, projectId);
        } catch (cloneErr) {
          if (cloneErr.message && (cloneErr.message.includes("403") || cloneErr.message.includes("access") || cloneErr.message.includes("not granted"))) {
            appendLog(projectId, `Token-based clone failed. Trying public clone...`, "warn");
            try {
              await executeCommand(`git clone -b ${project.branch} ${repoUrl} ${projectId}_temp`, APPS_DIR, projectId);
            } catch (pubErr) {
              throw new Error(`Cannot access repository. This may be a private repo.\nFix: Go to Settings → Git Integration → click 'Connect GitHub' to refresh your token.`);
            }
          } else {
            throw cloneErr;
          }
        }
      } else {
        appendLog(projectId, `Pulling latest changes from ${project.branch} into temp directory...`, "info");
        try {
          await executeCommand(`git fetch origin`, tempDir, projectId);
          await executeCommand(`git checkout ${project.branch}`, tempDir, projectId);
          await executeCommand(`git pull ${cloneUrl} ${project.branch}`, tempDir, projectId);
        } catch (err) {
          appendLog(projectId, `Failed to switch/pull branch, performing fresh clone...`, "warn");
          try { rmrf(tempDir); } catch(e) {}
          await executeCommand(`git clone -b ${project.branch} ${cloneUrl} ${projectId}_temp`, APPS_DIR, projectId);
        }
      }
    }

    // Auto-detect root directory if not specified
    let autoRootDir = project.rootDir;
    if (!autoRootDir) {
      try {
        const items = fs.readdirSync(tempDir).filter(f => f !== '.git' && f !== '.github');
        if (!items.includes("package.json") && !items.includes("index.html") && !items.includes("requirements.txt") && !items.includes("Dockerfile")) {
          const dirs = items.filter(f => fs.statSync(path.join(tempDir, f)).isDirectory());
          const files = items.filter(f => fs.statSync(path.join(tempDir, f)).isFile());
          
          if (dirs.length === 1 && !["node_modules", "public", "dist", "build", "venv", ".venv"].includes(dirs[0])) {
            const harmlessFiles = ["readme.md", "license", "license.md", ".gitignore", "dockerfile"];
            if (files.every(f => harmlessFiles.includes(f.toLowerCase()))) {
              autoRootDir = dirs[0];
            }
          }
          
          if (!autoRootDir) {
            for (const dir of dirs) {
              const dirPath = path.join(tempDir, dir);
              if (project.framework === 'python' && (fs.existsSync(path.join(dirPath, "requirements.txt")) || fs.existsSync(path.join(dirPath, "manage.py")))) {
                autoRootDir = dir;
                break;
              }
            }
          }
          
          if (!autoRootDir) {
            for (const dir of dirs) {
              const dirPath = path.join(tempDir, dir);
              if (fs.existsSync(path.join(dirPath, "package.json")) || fs.existsSync(path.join(dirPath, "index.html")) || fs.existsSync(path.join(dirPath, "requirements.txt"))) {
                autoRootDir = dir;
                break;
              }
            }
          }
        }
      } catch (e) {}

      if (autoRootDir) {
        appendLog(projectId, `Automatically detected Root Directory: ${autoRootDir}`, "info");
        updateProject(projectId, { rootDir: autoRootDir });
        project.rootDir = autoRootDir;
      }
    }

    // Adjust working directory
    const workingDir = project.rootDir ? path.join(tempDir, project.rootDir) : tempDir;
    
    // Inject Environment Variables into .env file before build
    if (project.env && Object.keys(project.env).length > 0) {
      appendLog(projectId, `Writing environment variables to .env file...`, "info");
      const envContent = Object.entries(project.env)
        .map(([key, val]) => `${key}=${val}`)
        .join('\n');
      fs.writeFileSync(path.join(workingDir, '.env'), envContent);
    }

    // 2. Framework Detection
    let framework = project.framework && project.framework !== "auto" ? project.framework : "static";
    if (!project.framework || project.framework === "auto") {
      if (project.repository !== "raw") {
        framework = await detectFramework(workingDir);
      }
    }

    // Auto-upgrade static to node/express if a server entry script (server.js, app.js, etc.) is found
    if (framework === "static") {
      const serverEntry = findNodeServerEntry(workingDir);
      if (serverEntry) {
        framework = "node";
        try {
          const entryContent = fs.readFileSync(path.join(workingDir, serverEntry), "utf8");
          if (entryContent.includes("express") || entryContent.includes("require('express')")) {
            framework = "express";
          }
        } catch(e) {}
        appendLog(projectId, `[Auto-Detect] Found Node server script '${serverEntry}'. Upgraded runtime from static to ${framework}.`, "info");
      }
    }

    updateProject(projectId, { framework });
    appendLog(projectId, `Detected framework: ${framework} in ${workingDir}`, "info");

    // 3. Port Allocation
    let port = project.port;
    if (!port) {
      port = await findFreePort();
      updateProject(projectId, { port });
      appendLog(projectId, `Allocated port: ${port}`, "info");
    }

    // Auto-fix any hardcoded ports in project files (server.js, index.js, app.js, app.py, package.json, etc.)
    try {
      const fixed = autoFixProjectPorts(workingDir, port, projectId);
      if (fixed.length > 0) {
        appendLog(projectId, `Auto-fixed hardcoded ports in ${fixed.length} file(s): ${fixed.join(", ")}`, "info");
      }
    } catch (fixErr) {
      appendLog(projectId, `Port auto-fix warning: ${fixErr.message}`, "warn");
    }

    // 4. Install & Build inside TEMP DIR
    if (["nextjs", "react", "vue", "vite", "express", "node", "astro"].includes(framework)) {
      // Auto-setup package.json if framework is node or express and package.json is missing or lacks start script
      if (["node", "express"].includes(framework)) {
        const pkgPath = path.join(workingDir, "package.json");
        const entryFile = findNodeServerEntry(workingDir) || "server.js";
        
        if (!fs.existsSync(pkgPath)) {
          appendLog(projectId, `[Auto-Setup] No package.json found. Analyzing ${entryFile} to auto-generate package.json...`, "info");
          let detectedDeps = {};
          if (fs.existsSync(path.join(workingDir, entryFile))) {
            try {
              const entryCode = fs.readFileSync(path.join(workingDir, entryFile), "utf8");
              detectedDeps = extractNodeDependencies(entryCode);
            } catch(e) {}
          }
          if (framework === "express" && !detectedDeps["express"]) {
            detectedDeps["express"] = "^4.19.2";
          }
          const generatedPkg = {
            name: project.name ? project.name.toLowerCase().replace(/[^a-z0-9]/g, "-") : "app",
            version: "1.0.0",
            main: entryFile,
            scripts: {
              start: `node ${entryFile}`
            },
            dependencies: Object.keys(detectedDeps).length > 0 ? detectedDeps : { express: "^4.19.2" }
          };
          fs.writeFileSync(pkgPath, JSON.stringify(generatedPkg, null, 2), "utf8");
          appendLog(projectId, `[Auto-Setup] Created package.json with entry '${entryFile}' and dependencies: ${Object.keys(generatedPkg.dependencies).join(", ")}`, "success");
        } else {
          try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
            if (!pkg.scripts?.start && (!pkg.main || !fs.existsSync(path.join(workingDir, pkg.main)))) {
              pkg.main = entryFile;
              pkg.scripts = pkg.scripts || {};
              pkg.scripts.start = `node ${entryFile}`;
              fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), "utf8");
              appendLog(projectId, `[Auto-Setup] Added start script "node ${entryFile}" to package.json`, "info");
            }
          } catch(e) {}
        }
      }

      appendLog(projectId, `Installing dependencies...`, "info");
      
      // Ensure clean node_modules to avoid Turbopack/symlink caching bugs
      try { rmrf(path.join(workingDir, "node_modules")); } catch(e) {}
      
      const installCmd = project.installCmd || "npm install --legacy-peer-deps";
      await executeCommand(installCmd, workingDir, projectId);
      
      if (framework !== "node" && framework !== "express") {
         appendLog(projectId, `Building project...`, "info");
         
         // Clear Next.js cache to avoid invariant errors during incremental builds
         if (framework === 'nextjs') {
           try { rmrf(path.join(workingDir, ".next")); } catch(e) {}
           
           // Hotfix: Next.js 16 Turbopack crashes when prerendering internal _global-error.
           // Creating a minimal client-side global-error file bypasses the bug.
           const appDir = fs.existsSync(path.join(workingDir, 'src', 'app')) 
             ? path.join(workingDir, 'src', 'app') 
             : fs.existsSync(path.join(workingDir, 'app')) 
               ? path.join(workingDir, 'app') 
               : null;
               
           if (appDir) {
             const hasGlobalError = fs.existsSync(path.join(appDir, 'global-error.tsx')) || 
                                    fs.existsSync(path.join(appDir, 'global-error.jsx')) || 
                                    fs.existsSync(path.join(appDir, 'global-error.js'));
             if (!hasGlobalError) {
               fs.writeFileSync(path.join(appDir, 'global-error.jsx'), `'use client';\nexport default function GlobalError({error, reset}) { return (<html><body><h2>Something went wrong!</h2><button onClick={() => reset()}>Try again</button></body></html>); }`);
               appendLog(projectId, `Hotfix: Injected global-error.jsx to bypass Next.js build bug`, "warn");
             }
           }
         }

          // Hotfix: Vite + TS projects often fail on minor type errors because `tsc -b` is in the build script.
          // We will strip it out to ensure a smooth deployment experience.
          if (framework === 'vite' || framework === 'react' || framework === 'vue') {
            try {
              const pkgPath = path.join(workingDir, "package.json");
              if (fs.existsSync(pkgPath)) {
                let pkgStr = fs.readFileSync(pkgPath, "utf8");
                let pkg = JSON.parse(pkgStr);
                if (pkg.scripts && pkg.scripts.build && pkg.scripts.build.includes("tsc")) {
                   pkg.scripts.build = pkg.scripts.build.replace(/tsc -b && /g, "").replace(/tsc && /g, "");
                   fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
                   appendLog(projectId, `Hotfix: Removed strict TypeScript type checking from build script to prevent build failure`, "warn");
                }
              }
            } catch (e) {}
          }

         // DO NOT catch the error. If build fails, it will skip Atomic Swap and throw to the catch block!
         const buildCmd = project.buildCmd || "npm run build";
         await executeCommand(buildCmd, workingDir, projectId);
      }
    } else if (framework === "python") {
      appendLog(projectId, `Setting up Python virtual environment...`, "info");
      const venvDir = path.join(workingDir, "venv");
      if (!fs.existsSync(venvDir)) {
        try {
          await executeCommand("python3 -m venv venv", workingDir, projectId);
        } catch (e) {
          await executeCommand("python -m venv venv", workingDir, projectId);
        }
      }
      
      appendLog(projectId, `Installing Python dependencies...`, "info");
      
      const isWin = os.platform() === 'win32';
      const venvBinDir = isWin ? path.join(workingDir, "venv", "Scripts") : path.join(workingDir, "venv", "bin");
      const pathKey = isWin ? "Path" : "PATH";
      const originalPath = process.env[pathKey] || process.env.PATH || "";
      const pythonEnv = {
        [pathKey]: `${venvBinDir}${path.delimiter}${originalPath}`,
        VIRTUAL_ENV: path.join(workingDir, "venv")
      };
      
      const installCmd = project.installCmd || "pip install -r requirements.txt";
      await executeCommand(installCmd, workingDir, projectId, pythonEnv);
    } else if (framework === "docker") {
      appendLog(projectId, `Building Docker image storage-project-${projectId}...`, "info");
      await executeCommand(`docker build -t storage-project-${projectId} .`, workingDir, projectId);
      appendLog(projectId, `Pruning unused Docker cache and layers...`, "info");
      await executeCommand(`docker system prune -f`, workingDir, projectId).catch(()=>{});
    } else if (framework === "docker-compose") {
      appendLog(projectId, `Building Docker Compose services...`, "info");
      await executeCommand(`docker compose build`, workingDir, projectId);
      appendLog(projectId, `Pruning unused Docker cache and layers...`, "info");
      await executeCommand(`docker system prune -f`, workingDir, projectId).catch(()=>{});
    }

    // ATOMIC SWAP - Build Succeeded!
    appendLog(projectId, `Build successful! Performing atomic swap...`, "success");

    // INJECT ANALYTICS
    try {
      const injectPaths = [
        path.join(workingDir, "index.html"),
        path.join(workingDir, "public", "index.html"),
        path.join(workingDir, "dist", "index.html"),
        path.join(workingDir, "build", "index.html")
      ];
      
      const storageUrl = process.env.NEXT_PUBLIC_API_URL || process.env.STORAGE_SERVER_URL || 'http://localhost:5000';
      const scriptTag = `\n    <script src="${storageUrl}/analytics/script.js?projectId=${projectId}" defer></script>\n`;
      
      let injected = false;
      for (const p of injectPaths) {
        if (fs.existsSync(p)) {
          let html = fs.readFileSync(p, 'utf8');
          if (!html.includes('analytics/script.js') && html.includes('</head>')) {
            html = html.replace('</head>', scriptTag + '</head>');
            fs.writeFileSync(p, html);
            injected = true;
          } else if (!html.includes('analytics/script.js') && html.includes('</body>')) {
            html = html.replace('</body>', scriptTag + '</body>');
            fs.writeFileSync(p, html);
            injected = true;
          }
        }
      }
      if (injected) {
        appendLog(projectId, `Automatically injected Visitor Analytics tracking script.`, "success");
      }
    } catch(e) {}

    // Backup current live project
    if (fs.existsSync(projectDir)) {
      const backupPath = path.join(BACKUPS_DIR, `${projectId}_last`);
      try { rmrf(backupPath); fs.renameSync(projectDir, backupPath); } catch(e) {
        appendLog(projectId, `Warning: Failed to backup old directory.`, "warn");
      }
    }

    // Move temp dir to live dir
    try {
      fs.renameSync(tempDir, projectDir);
    } catch(e) {
      // Fallback to copy/delete if cross-device link issues
      cpr(tempDir, projectDir);
      rmrf(tempDir);
    }

    // Recompute live working dir
    const liveWorkingDir = project.rootDir ? path.join(projectDir, project.rootDir) : projectDir;

    // 5. Start with PM2
    appendLog(projectId, `Starting application with PM2...`, "info");
    
    // 5a. Database Container Provisioning
    if (project.database === "postgres") {
      const dbContainerName = `storage-db-${projectId}`;
      const dbPassword = project.dbPassword || crypto.randomBytes(16).toString("hex");
      const dbUser = "storage_user";
      const dbName = "storage_db";
      let dbPort = project.dbPort;
      if (!dbPort) {
        dbPort = await findFreePort(20001, 30000);
        updateProject(projectId, { dbPort, dbPassword });
        project.dbPort = dbPort;
        project.dbPassword = dbPassword;
      }
      appendLog(projectId, `Provisioning PostgreSQL database container: ${dbContainerName} on port ${dbPort}...`, "info");
      await executeCommand(`docker rm -f ${dbContainerName}`, liveWorkingDir, projectId).catch(()=>{});
      const pgCmd = `docker run -d --name ${dbContainerName} --restart always -e POSTGRES_USER=${dbUser} -e POSTGRES_PASSWORD=${dbPassword} -e POSTGRES_DB=${dbName} -p ${dbPort}:5432 postgres:15`;
      await executeCommand(pgCmd, liveWorkingDir, projectId);
      
      const hostIp = os.platform() === 'win32' ? "localhost" : "172.17.0.1";
      project.env = {
        ...project.env,
        DATABASE_URL: `postgresql://${dbUser}:${dbPassword}@${hostIp}:${dbPort}/${dbName}`
      };
    } else if (project.database === "sqlite") {
      project.env = {
        ...project.env,
        DATABASE_URL: `sqlite://${path.join(liveWorkingDir, "database.sqlite").replace(/\\/g, '/')}`
      };
    }

    // Auto-fix hardcoded ports in live working directory
    try {
      const fixedLive = autoFixProjectPorts(liveWorkingDir, port, projectId);
      if (fixedLive.length > 0) {
        appendLog(projectId, `Live auto-fixed hardcoded ports in: ${fixedLive.join(", ")}`, "info");
      }
    } catch (fixErr) {
      appendLog(projectId, `Live port auto-fix warning: ${fixErr.message}`, "warn");
    }

    // Always create universal Node.js port hijacker in live working dir with idle traffic tracking
    const universalHijacker = `const net = require('net');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const dynamicPort = process.env.PORT ? parseInt(process.env.PORT, 10) : null;

const trafficFile = path.join(__dirname, '.last_traffic');
let lastTouch = 0;
function touchTraffic() {
  const now = Date.now();
  if (now - lastTouch > 5000) {
    lastTouch = now;
    try { fs.writeFileSync(trafficFile, String(now)); } catch(e) {}
  }
}

if (dynamicPort) {
  const patchListen = (proto, label) => {
    if (!proto || !proto.listen) return;
    const orig = proto.listen;
    proto.listen = function(...args) {
      try {
        this.on('request', touchTraffic);
        this.on('connection', touchTraffic);
      } catch(e) {}
      if (typeof args[0] === 'number' || (typeof args[0] === 'string' && !isNaN(args[0]))) {
        const reqPort = parseInt(args[0], 10);
        if (reqPort !== dynamicPort) {
          console.warn('[PORT AUTO-FIX] Intercepted hardcoded port ' + reqPort + ' -> Auto-remapped to allocated port ' + dynamicPort);
          args[0] = dynamicPort;
        }
      } else if (args[0] && typeof args[0] === 'object' && args[0].port) {
        const reqPort = parseInt(args[0].port, 10);
        if (reqPort !== dynamicPort) {
          console.warn('[PORT AUTO-FIX] Intercepted hardcoded object port ' + reqPort + ' -> Auto-remapped to allocated port ' + dynamicPort);
          args[0].port = dynamicPort;
        }
      }
      return orig.apply(this, args);
    };
  };

  patchListen(net.Server?.prototype, 'net.Server');
  patchListen(http.Server?.prototype, 'http.Server');
  patchListen(https.Server?.prototype, 'https.Server');
}
`;
    fs.writeFileSync(path.join(liveWorkingDir, "port-hijacker.cjs"), universalHijacker);

    // Create .env file for the app with all common port variables
    const envVars = { 
      NODE_ENV: "production", 
      ...project.env, 
      PORT: port,
      UVICORN_PORT: port,
      FLASK_RUN_PORT: port,
      FASTAPI_PORT: port,
      SERVER_PORT: port,
      HTTP_PORT: port
    };

    // Inject port hijacker into Node.js runtime
    if (["nextjs", "react", "vue", "vite", "express", "node", "astro"].includes(framework)) {
      envVars.NODE_OPTIONS = (envVars.NODE_OPTIONS ? envVars.NODE_OPTIONS + " " : "") + "-r ./port-hijacker.cjs";
    }

    if (framework === "python") {
      const isWin = os.platform() === 'win32';
      const liveVenvBinDir = isWin 
        ? path.join(liveWorkingDir, "venv", "Scripts") 
        : path.join(liveWorkingDir, "venv", "bin");
      const pathKey = isWin ? "Path" : "PATH";
      const originalPath = process.env[pathKey] || process.env.PATH || "";
      envVars[pathKey] = `${liveVenvBinDir}${path.delimiter}${originalPath}`;
      envVars.VIRTUAL_ENV = path.join(liveWorkingDir, "venv");
    }
    const envString = Object.entries(envVars).map(([k,v]) => `${k}=${v}`).join("\n");
    fs.writeFileSync(path.join(liveWorkingDir, ".env"), envString);

    let startCmd = project.startCmd;
    if (framework === "docker") {
      await executeCommand(`docker rm -f storage-project-${projectId}`, liveWorkingDir, projectId).catch(()=>{});
    }

    if (!startCmd) {
      if (framework === "react" || framework === "vue" || framework === "vite") {
        const outDir = fs.existsSync(path.join(liveWorkingDir, "build")) ? "build" : "dist";
        const cjsPath = path.join(liveWorkingDir, outDir, "server.cjs");
        const jsPath = path.join(liveWorkingDir, outDir, "server.js");

        if (fs.existsSync(cjsPath)) {
          startCmd = `node -r ./port-hijacker.cjs ${outDir}/server.cjs`;
        } else if (fs.existsSync(jsPath)) {
          startCmd = `node -r ./port-hijacker.cjs ${outDir}/server.js`;
        } else {
          startCmd = `npm install serve && ./node_modules/.bin/serve -s ${outDir} -p ${port}`;
        }
      } else if (framework === "astro") {
        startCmd = `npm install serve && ./node_modules/.bin/serve -s dist -p ${port}`;
      } else if (framework === "node" || framework === "express") {
        let entryFile = null;
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(liveWorkingDir, "package.json"), "utf8"));
          if (pkg.scripts?.start) {
            startCmd = "npm start";
          } else if (pkg.main && fs.existsSync(path.join(liveWorkingDir, pkg.main))) {
            entryFile = pkg.main;
          }
        } catch(e) {}

        if (!startCmd) {
          if (!entryFile) {
            entryFile = findNodeServerEntry(liveWorkingDir) || "server.js";
          }
          startCmd = `node -r ./port-hijacker.cjs ${entryFile}`;
        }
      } else if (framework === "static") {
        const serverFile = findNodeServerEntry(liveWorkingDir);
        if (serverFile) {
          appendLog(projectId, `[Auto-Detect] Found Node server script '${serverFile}' in static project. Starting with Node.js to enable backend APIs...`, "info");
          startCmd = `node -r ./port-hijacker.cjs ${serverFile}`;
        } else {
          startCmd = `npx -y serve . -p ${port}`;
        }
      } else if (framework === "python") {
        if (fs.existsSync(path.join(liveWorkingDir, "manage.py"))) {
          startCmd = `python manage.py runserver 0.0.0.0:${port}`;
        } else if (fs.existsSync(path.join(liveWorkingDir, "app.py"))) {
          startCmd = `python app.py`;
        } else if (fs.existsSync(path.join(liveWorkingDir, "main.py"))) {
          startCmd = `python main.py`;
        } else {
          startCmd = `python app.py`;
        }
      } else if (framework === "docker") {
        const containerPort = getDockerExposePort(liveWorkingDir);
        startCmd = `docker run --rm --name storage-project-${projectId} --env-file .env -p ${port}:${containerPort} storage-project-${projectId}`;
      } else {
        startCmd = "npm start";
      }
    }

    await executeCommand(`pm2 delete ${projectId}`, liveWorkingDir, projectId).catch(()=>{});
    
    let [execCmd, ...args] = startCmd.split(" ");

    // PM2 treats the `script` field as a Node.js module path, NOT a shell command.
    // Setting script: "npx" makes it try to require("npx") which fails on restart.
    // Fix: Always use a small Node.js runner that spawns the command with shell:true.
    const runnerCode = `const { spawn } = require('child_process');
const proc = spawn(${JSON.stringify(startCmd)}, [], { stdio: 'inherit', shell: true, cwd: __dirname });
proc.on('exit', code => process.exit(code || 0));
process.on('SIGINT', () => proc.kill('SIGINT'));
process.on('SIGTERM', () => proc.kill('SIGTERM'));
`;
    fs.writeFileSync(path.join(liveWorkingDir, "pm2-runner.cjs"), runnerCode);
    
    const ecosystemCode = `module.exports = {
      apps: [{
        name: "${projectId}",
        script: "pm2-runner.cjs",
        cwd: "${liveWorkingDir.replace(/\\/g, '/')}",
        env: ${JSON.stringify(envVars)}
      }]
    };`;

    fs.writeFileSync(path.join(liveWorkingDir, "ecosystem.config.cjs"), ecosystemCode);
    
    await executeCommand(`pm2 start ecosystem.config.cjs`, liveWorkingDir, projectId);
    await executeCommand(`pm2 save`, liveWorkingDir, projectId);

    // 5.5. Health Check Loop with Multi-Port Fallback Auto-Discovery
    if (framework !== "docker" && framework !== "docker-compose" && framework !== "static") {
      appendLog(projectId, `Waiting for application to become healthy on port ${port}...`, "info");
      let isHealthy = false;
      const startTime = Date.now();
      const maxWait = 45000; // 45 seconds
      const http = require('http');
      
      while (Date.now() - startTime < maxWait) {
        await new Promise((resolve) => {
          const req = http.get(`http://localhost:${port}`, (res) => {
            isHealthy = true;
            resolve();
          });
          req.on('error', () => {
            resolve();
          });
          req.end();
        });
        if (isHealthy) break;

        // If after 8 seconds not healthy on primary port, scan common fallback ports
        if (Date.now() - startTime > 8000) {
          const candidatePorts = [3000, 8080, 5000, 8000, 4000, 5173, 4173, 8001, 3001, 8888];
          for (const cPort of candidatePorts) {
            if (cPort === port) continue;
            const responded = await new Promise((resProbe) => {
              const probeReq = http.get(`http://localhost:${cPort}`, (r) => {
                resProbe(true);
              });
              probeReq.on('error', () => resProbe(false));
              probeReq.setTimeout(800, () => { probeReq.destroy(); resProbe(false); });
            });
            if (responded) {
              appendLog(projectId, `[Auto-Fix Port] Detected app running on fallback port ${cPort}! Automatically adopting port ${cPort}...`, "warn");
              port = cPort;
              updateProject(projectId, { port: cPort });

              // ── PERMANENT FIX ──────────────────────────────────────────────
              // Persist the adopted port so every future PM2 restart (including
              // after server reboots) uses the correct port, rather than letting
              // the app fall back to 3000 and collide with other processes.
              envVars.PORT = cPort;
              envVars.SERVER_PORT = cPort;
              const fixedEnvString = Object.entries(envVars).map(([k,v]) => `${k}=${v}`).join("\n");
              fs.writeFileSync(path.join(liveWorkingDir, ".env"), fixedEnvString);

              const fixedEcosystemCode = `module.exports = {\n  apps: [{\n    name: "${projectId}",\n    script: "pm2-runner.cjs",\n    cwd: "${liveWorkingDir.replace(/\\/g, '/')}",\n    env: ${JSON.stringify(envVars)}\n  }]\n};`;
              fs.writeFileSync(path.join(liveWorkingDir, "ecosystem.config.cjs"), fixedEcosystemCode);

              await executeCommand(`pm2 restart ${projectId} --update-env`, liveWorkingDir, projectId).catch(() => {});
              await executeCommand(`pm2 save`, liveWorkingDir, projectId).catch(() => {});
              appendLog(projectId, `[Auto-Fix Port] Port ${cPort} persisted to .env and ecosystem.config.cjs. PM2 restarted with correct env.`, "info");
              // ───────────────────────────────────────────────────────────────

              isHealthy = true;
              break;
            }
          }
          if (isHealthy) break;
        }

        await new Promise(r => setTimeout(r, 2000));
      }
      
      if (!isHealthy) {
        appendLog(projectId, `[SMART AUTO-HEAL] Primary health check on port ${port} did not respond. Initiating automated port recovery...`, "warn");
        try {
          const healedPort = await findFreePort(12000, 25000);
          appendLog(projectId, `[SMART AUTO-HEAL] Allocating fresh clean port ${healedPort}...`, "info");
          
          const healedFiles = autoFixProjectPorts(liveWorkingDir, healedPort, projectId);
          appendLog(projectId, `[SMART AUTO-HEAL] Auto-patched hardcoded ports in ${healedFiles.length} file(s)`, "info");
          
          envVars.PORT = healedPort;
          envVars.UVICORN_PORT = healedPort;
          envVars.FLASK_RUN_PORT = healedPort;
          envVars.FASTAPI_PORT = healedPort;
          envVars.SERVER_PORT = healedPort;
          envVars.HTTP_PORT = healedPort;
          const healedEnvString = Object.entries(envVars).map(([k,v]) => `${k}=${v}`).join("\n");
          fs.writeFileSync(path.join(liveWorkingDir, ".env"), healedEnvString);
          
          const healedEcosystemCode = `module.exports = {
            apps: [{
              name: "${projectId}",
              script: "pm2-runner.cjs",
              cwd: "${liveWorkingDir.replace(/\\/g, '/')}",
              env: ${JSON.stringify(envVars)}
            }]
          };`;
          fs.writeFileSync(path.join(liveWorkingDir, "ecosystem.config.cjs"), healedEcosystemCode);
          
          await executeCommand(`pm2 restart ecosystem.config.cjs`, liveWorkingDir, projectId);
          
          const healStartTime = Date.now();
          while (Date.now() - healStartTime < 20000) {
            await new Promise((resolve) => {
              const req = http.get(`http://localhost:${healedPort}`, (res) => {
                isHealthy = true;
                resolve();
              });
              req.on('error', () => resolve());
              req.end();
            });
            if (isHealthy) break;
            await new Promise(r => setTimeout(r, 1500));
          }
          
          if (isHealthy) {
            port = healedPort;
            updateProject(projectId, { 
              port: healedPort, 
              autoHealed: { port: healedPort, timestamp: new Date().toISOString(), files: healedFiles } 
            });
            appendLog(projectId, `⚡ [SMART AUTO-HEAL SUCCESS] Application recovered and responding on port ${healedPort}!`, "success");
          }
        } catch (healErr) {
          appendLog(projectId, `[SMART AUTO-HEAL] Self-healing attempt encountered error: ${healErr.message}`, "warn");
        }
      }

      if (!isHealthy) {
        throw new Error(`Health check failed: Application did not bind to port ${port} within ${maxWait/1000} seconds. Check the logs. It may have crashed or failed to start.`);
      }
      appendLog(projectId, `Application is healthy and responding on port ${port}!`, "success");
    }

    // 6. Cloudflare Tunnel
    if (!project.domains || !Array.isArray(project.domains) || project.domains.length === 0) {
      const globalSettings = readGlobalSettings();
      const baseDomain = globalSettings.defaultBaseDomain || "subhan.tech";
      const autoDomain = generateAutoDomain(project.name || project.id, readProjects(), baseDomain);
      project.domains = [autoDomain];
      updateProject(projectId, { domains: project.domains });
      appendLog(projectId, `[Auto-Domain] Automatically assigned domain: ${autoDomain}`, "success");
    }

    if (project.domains && project.domains.length > 0) {
      appendLog(projectId, `Configuring Cloudflare Tunnels for ${project.domains.join(', ')}...`, "info");
      for (const domain of project.domains) {
        try {
          await cloudflareManager.addRoute(domain, port);
          appendLog(projectId, `Cloudflare Tunnel successfully updated for ${domain}.`, "info");
        } catch (err) {
          if (err.message.includes("already exists")) {
            appendLog(projectId, `Route for ${domain} already exists in tunnel config.`, "warn");
          } else {
            appendLog(projectId, `Cloudflare Tunnel error for ${domain}: ${err.message}`, "error");
            appendLog(projectId, `Deployment succeeded but tunnel needs manual config.`, "warn");
          }
        }
      }
    }

    updateProject(projectId, { 
      status: "running", 
      lastDeployment: new Date().toISOString() 
    });
    appendLog(projectId, `Deployment successful!`, "success");
    activeDeployments.delete(projectId);

  } catch (err) {
    appendLog(projectId, `Deployment failed: ${err.message}`, "error");
    
    // Rollback by cleaning up temp dir if it exists
    const tempDir = path.join(APPS_DIR, `${projectId}_temp`);
    if (fs.existsSync(tempDir)) {
      appendLog(projectId, `Rolling back: Deleting broken temporary build directory. Live app remains online.`, "info");
      try { rmrf(tempDir); } catch(e) {}
    }
    
    updateProject(projectId, { status: "failed" });
    activeDeployments.delete(projectId);
    throw err;
  }
}

async function stopProject(projectId) {
  await executeCommand(`pm2 stop ${projectId}`, os.tmpdir(), projectId).catch(()=> {});
  await executeCommand(`docker rm -f storage-project-${projectId}`, os.tmpdir(), projectId).catch(()=> {});
  updateProject(projectId, { status: "stopped" });
}

async function rollbackProject(projectId) {
  const project = getProject(projectId);
  if (!project) throw new Error("Project not found");

  appendLog(projectId, `Starting rollback...`, "info");
  const projectDir = path.join(APPS_DIR, projectId);
  const backupPath = path.join(BACKUPS_DIR, `${projectId}_last`);

  if (!fs.existsSync(backupPath)) {
    throw new Error("No previous backup found to rollback to.");
  }

  rmrf(projectDir);
  cpr(backupPath, projectDir);
  
  const workingDir = project.rootDir ? path.join(projectDir, project.rootDir) : projectDir;
  
  // Create .env file for the app
  const envVars = { ...project.env, PORT: project.port };
  const envString = Object.entries(envVars).map(([k,v]) => `${k}=${v}`).join("\n");
  fs.writeFileSync(path.join(workingDir, ".env"), envString);
  
  await executeCommand(`pm2 restart ${projectId} --update-env`, workingDir, projectId);
  updateProject(projectId, { status: "running" });
  appendLog(projectId, `Rollback successful!`, "success");
}

async function restartAllRunningProjects() {
  const projects = readProjects();
  const running = projects.filter(p => p.status === "running");
  const results = [];
  for (const project of running) {
    try {
      if (project.framework === "docker" || project.framework === "docker-compose") {
        await executeCommand(`docker restart storage-project-${project.id}`, os.tmpdir(), project.id).catch(() => {});
      } else {
        await executeCommand(`pm2 restart ${project.id}`, os.tmpdir(), project.id).catch(() => {});
      }
      results.push({ id: project.id, name: project.name, success: true });
    } catch (err) {
      results.push({ id: project.id, name: project.name, success: false, error: err.message });
    }
  }
  return { restartedCount: results.filter(r => r.success).length, total: running.length, results };
}

async function stopAllProjects() {
  const projects = readProjects();
  const running = projects.filter(p => p.status === "running");
  for (const project of running) {
    await stopProject(project.id).catch(() => {});
  }
  return { stoppedCount: running.length };
}

async function cleanBuildCache() {
  let cleanedLogs = 0;
  if (fs.existsSync(LOGS_DIR)) {
    const files = fs.readdirSync(LOGS_DIR);
    for (const f of files) {
      try {
        const fp = path.join(LOGS_DIR, f);
        fs.writeFileSync(fp, "");
        cleanedLogs++;
      } catch {}
    }
  }
  try {
    await executeCommand(`docker image prune -f`, os.tmpdir(), "global-clean").catch(() => {});
  } catch {}
  return { cleanedLogs, message: "Build cache and logs purged successfully" };
}

function exportAllProjectsBackup() {
  const projects = readProjects();
  const globalSettings = readGlobalSettings();
  return {
    version: "2.0",
    app: "LootOps Deployments",
    exportedAt: new Date().toISOString(),
    projectCount: projects.length,
    globalSettings,
    projects
  };
}

function importProjectsBackup(backup, mode = "merge") {
  if (!backup || !Array.isArray(backup.projects)) {
    throw new Error("Invalid backup format: missing projects array");
  }
  const existing = mode === "overwrite" ? [] : readProjects();
  let added = 0;
  let updated = 0;

  for (const proj of backup.projects) {
    const idx = existing.findIndex(p => p.id === proj.id || (p.name && p.name.toLowerCase() === proj.name?.toLowerCase()));
    if (idx !== -1) {
      existing[idx] = { ...existing[idx], ...proj, updatedAt: new Date().toISOString() };
      updated++;
    } else {
      existing.push({
        ...proj,
        id: proj.id || crypto.randomUUID(),
        status: "idle",
        createdAt: proj.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
      added++;
    }
  }
  writeProjects(existing);
  return { added, updated, total: existing.length };
}

function exportProjectBackup(projectId) {
  const project = getProject(projectId);
  if (!project) return null;
  return {
    version: "2.0",
    app: "LootOps Deployments",
    backupType: "single-project",
    exportedAt: new Date().toISOString(),
    project: {
      ...project,
      status: "idle",
      port: null
    }
  };
}

async function restoreFromZipBuffer(buffer, options = {}) {
  const AdmZip = require("adm-zip");
  const zip = new AdmZip(buffer);
  const zipEntries = zip.getEntries();
  const keepDomains = options.keepDomains !== false && options.keepDomains !== "false";
  const autoDeploy = options.autoDeploy !== false && options.autoDeploy !== "false";

  // Check for fleet manifest or single project manifest
  let fleetManifestEntry = zipEntries.find(e => e.entryName === "projects_manifest.json" || e.entryName === "lootops-fleet-manifest.json");
  let singleManifestEntry = zipEntries.find(e => e.entryName === "project_config.json" || e.entryName === "lootops-manifest.json" || e.entryName === "manifest.json" || e.entryName.endsWith("/project_config.json") || e.entryName.endsWith("/lootops-manifest.json"));

  const restoredProjects = [];
  const existingProjects = readProjects();

  // Mode 1: Restore directly into an existing target project ID
  if (options.targetProjectId) {
    const targetProject = getProject(options.targetProjectId);
    if (!targetProject) throw new Error("Target project not found to restore into: " + options.targetProjectId);

    const projectDir = path.join(APPS_DIR, options.targetProjectId);
    fs.mkdirSync(projectDir, { recursive: true });

    // Detect common top-level directory wrapper
    const nonDirEntries = zipEntries.filter(e => !e.isDirectory);
    let commonPrefix = "";
    if (nonDirEntries.length > 0) {
      const firstParts = nonDirEntries[0].entryName.split("/");
      if (firstParts.length > 1) {
        const potentialPrefix = firstParts[0] + "/";
        const allSharePrefix = nonDirEntries.every(e => e.entryName.startsWith(potentialPrefix));
        if (allSharePrefix) commonPrefix = potentialPrefix;
      }
    }

    for (const entry of zipEntries) {
      if (entry.isDirectory) continue;
      let name = entry.entryName;
      if (commonPrefix && name.startsWith(commonPrefix)) {
        name = name.slice(commonPrefix.length);
      }
      if (name === "project_config.json" || name === "lootops-manifest.json" || name === "manifest.json" || name === "README_BACKUP.txt" || name === ".env.backup") continue;
      if (name.startsWith("src/")) name = name.slice(4);
      else if (name.startsWith("source/")) name = name.slice(7);

      const targetPath = path.join(projectDir, name);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, entry.getData());
    }

    // Read index.html if static or raw
    if (fs.existsSync(path.join(projectDir, "index.html"))) {
      try {
        targetProject.rawContent = fs.readFileSync(path.join(projectDir, "index.html"), "utf8");
      } catch (e) {}
    }

    updateProject(targetProject.id, { updatedAt: new Date().toISOString() });
    restoredProjects.push(targetProject);

    if (autoDeploy) {
      deployProject(targetProject.id).catch(err => console.error("Auto deploy failed for restored target project:", err));
    }

    return {
      success: true,
      restoredCount: 1,
      projects: [targetProject]
    };
  }

  // Mode 2: Single Project Backup with Manifest
  if (singleManifestEntry) {
    const rawJson = zip.readAsText(singleManifestEntry);
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch(e) {
      parsed = {};
    }
    const projData = parsed.project || parsed;

    const newId = (options.overwrite && projData.id) ? projData.id : crypto.randomUUID();

    let targetDomains = Array.isArray(projData.domains) ? [...projData.domains] : [];
    if (!keepDomains) {
      targetDomains = [];
    }

    const newProject = {
      id: newId,
      name: options.name || projData.name || "Restored App",
      description: projData.description || "",
      repository: projData.repository || "raw",
      branch: projData.branch || "main",
      runtime: projData.runtime || "node",
      framework: projData.framework || "static",
      domains: targetDomains,
      status: "idle",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastDeployment: null,
      env: projData.env || {},
      port: null,
      rootDir: projData.rootDir || "",
      installCmd: projData.installCmd || "",
      buildCmd: projData.buildCmd || "",
      startCmd: projData.startCmd || "",
      rawContent: projData.rawContent || "",
      database: projData.database || "none",
      folder: projData.folder || null,
      headers: projData.headers || [],
      redirects: projData.redirects || [],
      autoDeploy: projData.autoDeploy !== false
    };

    const projectDir = path.join(APPS_DIR, newId);
    fs.mkdirSync(projectDir, { recursive: true });

    let extractedFileCount = 0;
    for (const entry of zipEntries) {
      if (entry.isDirectory) continue;
      const name = entry.entryName;
      if (name.endsWith("project_config.json") || name.endsWith("lootops-manifest.json") || name.endsWith("manifest.json") || name === "README_BACKUP.txt" || name === ".env.backup") continue;

      let targetRelPath = name;
      if (targetRelPath.startsWith("src/")) targetRelPath = targetRelPath.slice(4);
      else if (targetRelPath.startsWith("source/")) targetRelPath = targetRelPath.slice(7);

      const targetPath = path.join(projectDir, targetRelPath);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, entry.getData());
      extractedFileCount++;
    }

    if (!newProject.rawContent && fs.existsSync(path.join(projectDir, "index.html"))) {
      try {
        newProject.rawContent = fs.readFileSync(path.join(projectDir, "index.html"), "utf8");
      } catch (e) {}
    } else if (newProject.rawContent && extractedFileCount === 0) {
      fs.writeFileSync(path.join(projectDir, "index.html"), newProject.rawContent, "utf8");
    }

    const existingIndex = existingProjects.findIndex(p => p.id === newId);
    if (existingIndex !== -1) {
      existingProjects[existingIndex] = newProject;
    } else {
      existingProjects.push(newProject);
    }
    writeProjects(existingProjects);
    restoredProjects.push(newProject);

    if (autoDeploy) {
      deployProject(newId).catch(err => console.error("Auto deploy failed for restored project:", err));
    }
  } 
  // Mode 3: Fleet Backup Manifest
  else if (fleetManifestEntry) {
    const rawJson = zip.readAsText(fleetManifestEntry);
    const parsed = JSON.parse(rawJson);
    const projectsList = parsed.projects || [];

    for (const projData of projectsList) {
      const newId = projData.id || crypto.randomUUID();
      let targetDomains = Array.isArray(projData.domains) ? [...projData.domains] : [];
      if (!keepDomains) targetDomains = [];

      const newProject = {
        ...projData,
        id: newId,
        domains: targetDomains,
        status: "idle",
        port: null,
        updatedAt: new Date().toISOString()
      };

      const projectDir = path.join(APPS_DIR, newId);
      fs.mkdirSync(projectDir, { recursive: true });

      const safeName = (projData.name || projData.id).replace(/[^a-zA-Z0-9_-]/g, "_");
      const projPrefix = `projects/${safeName}/`;

      for (const entry of zipEntries) {
        if (entry.isDirectory || !entry.entryName.startsWith(projPrefix)) continue;
        let targetRelPath = entry.entryName.slice(projPrefix.length);
        if (targetRelPath === "project_config.json" || targetRelPath === ".env.backup") continue;
        if (targetRelPath.startsWith("src/")) targetRelPath = targetRelPath.slice(4);

        const targetPath = path.join(projectDir, targetRelPath);
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, entry.getData());
      }

      if (!newProject.rawContent && fs.existsSync(path.join(projectDir, "index.html"))) {
        try {
          newProject.rawContent = fs.readFileSync(path.join(projectDir, "index.html"), "utf8");
        } catch (e) {}
      }

      const existingIndex = existingProjects.findIndex(p => p.id === newId);
      if (existingIndex !== -1) {
        existingProjects[existingIndex] = newProject;
      } else {
        existingProjects.push(newProject);
      }
      restoredProjects.push(newProject);

      if (autoDeploy) {
        deployProject(newId).catch(err => console.error("Auto deploy failed for restored fleet project:", err));
      }
    }

    writeProjects(existingProjects);
    if (parsed.globalSettings) {
      writeGlobalSettings(parsed.globalSettings);
    }
  } 
  // Mode 4: Generic Source Code / HTML / App ZIP Archive without Manifest
  else {
    const newId = crypto.randomUUID();
    const projectDir = path.join(APPS_DIR, newId);
    fs.mkdirSync(projectDir, { recursive: true });

    // Detect common top-level directory wrapper
    const nonDirEntries = zipEntries.filter(e => !e.isDirectory);
    let commonPrefix = "";
    if (nonDirEntries.length > 0) {
      const firstParts = nonDirEntries[0].entryName.split("/");
      if (firstParts.length > 1) {
        const potentialPrefix = firstParts[0] + "/";
        const allSharePrefix = nonDirEntries.every(e => e.entryName.startsWith(potentialPrefix));
        if (allSharePrefix) commonPrefix = potentialPrefix;
      }
    }

    // Extract all entries
    for (const entry of zipEntries) {
      if (entry.isDirectory) continue;
      let name = entry.entryName;
      if (commonPrefix && name.startsWith(commonPrefix)) {
        name = name.slice(commonPrefix.length);
      }
      if (name.includes("__MACOSX") || name.endsWith(".DS_Store")) continue;

      const targetPath = path.join(projectDir, name);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, entry.getData());
    }

    // Auto-detect framework & settings from extracted files
    let detectedFramework = "static";
    let detectedRuntime = "node";
    let detectedInstallCmd = "";
    let detectedBuildCmd = "";
    let detectedStartCmd = "";
    let detectedName = options.name || "Imported Zip App";
    let rawContent = "";

    const pkgPath = path.join(projectDir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (pkg.name && !options.name) detectedName = pkg.name;
        const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };

        detectedRuntime = "node";
        detectedInstallCmd = "npm install";

        if (allDeps["next"]) {
          detectedFramework = "nextjs";
          detectedBuildCmd = pkg.scripts?.build ? "npm run build" : "npx next build";
          detectedStartCmd = pkg.scripts?.start ? "npm start" : "npx next start";
        } else if (allDeps["vite"]) {
          detectedFramework = "vite";
          detectedBuildCmd = pkg.scripts?.build ? "npm run build" : "npx vite build";
          detectedStartCmd = pkg.scripts?.preview ? "npm run preview" : (pkg.scripts?.start || "npx serve dist -s");
        } else if (allDeps["express"] || allDeps["fastify"] || allDeps["koa"] || allDeps["@nestjs/core"]) {
          detectedFramework = "node";
          detectedBuildCmd = pkg.scripts?.build ? "npm run build" : "";
          detectedStartCmd = pkg.scripts?.start ? "npm start" : (pkg.main ? `node ${pkg.main}` : "node server.js");
        } else {
          detectedFramework = "node";
          detectedBuildCmd = pkg.scripts?.build ? "npm run build" : "";
          detectedStartCmd = pkg.scripts?.start ? "npm start" : "";
        }
      } catch (e) {}
    } else if (fs.existsSync(path.join(projectDir, "requirements.txt")) || fs.existsSync(path.join(projectDir, "app.py")) || fs.existsSync(path.join(projectDir, "main.py"))) {
      detectedRuntime = "python";
      detectedFramework = "python";
      detectedInstallCmd = "pip install -r requirements.txt";
      detectedStartCmd = fs.existsSync(path.join(projectDir, "app.py")) ? "python app.py" : "python main.py";
    } else if (fs.existsSync(path.join(projectDir, "Dockerfile"))) {
      detectedFramework = "docker";
    } else if (fs.existsSync(path.join(projectDir, "docker-compose.yml"))) {
      detectedFramework = "docker-compose";
    } else if (fs.existsSync(path.join(projectDir, "index.html"))) {
      detectedFramework = "static";
      try {
        rawContent = fs.readFileSync(path.join(projectDir, "index.html"), "utf8");
        const titleMatch = rawContent.match(/<title>([^<]+)<\/title>/i);
        if (titleMatch && titleMatch[1] && !options.name) {
          detectedName = titleMatch[1].trim();
        }
      } catch (e) {}
    }

    const newProject = {
      id: newId,
      name: detectedName,
      description: "Imported from ZIP archive",
      repository: "raw",
      branch: "main",
      runtime: detectedRuntime,
      framework: detectedFramework,
      domains: [],
      status: "idle",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastDeployment: null,
      env: {},
      port: null,
      rootDir: "",
      installCmd: detectedInstallCmd,
      buildCmd: detectedBuildCmd,
      startCmd: detectedStartCmd,
      rawContent,
      database: "none",
      folder: null,
      headers: [],
      redirects: [],
      autoDeploy: true
    };

    existingProjects.push(newProject);
    writeProjects(existingProjects);
    restoredProjects.push(newProject);

    if (autoDeploy) {
      deployProject(newId).catch(err => console.error("Auto deploy failed for generic imported zip app:", err));
    }
  }

  return {
    success: true,
    restoredCount: restoredProjects.length,
    projects: restoredProjects
  };
}

module.exports = {
  readProjects,
  writeProjects,
  getProject,
  createProject,
  updateProject,
  deleteProject,
  deployProject,
  stopProject,
  rollbackProject,
  checkPortAvailability,
  sanitizeRepoUrl,
  readGlobalSettings,
  writeGlobalSettings,
  restartAllRunningProjects,
  stopAllProjects,
  cleanBuildCache,
  exportAllProjectsBackup,
  exportProjectBackup,
  importProjectsBackup,
  restoreFromZipBuffer,
  autoFixProjectPorts,
  LOGS_DIR,
  DEPLOYMENTS_DIR,
  APPS_DIR
};
