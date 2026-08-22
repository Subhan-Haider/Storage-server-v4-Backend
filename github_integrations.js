const fs = require('fs');
const path = require('path');
const axios = require('axios');

const UPLOAD_PATH = process.env.UPLOAD_PATH || path.join(require('os').homedir(), "Media-Downloader");
const INTEGRATIONS_DIR = path.join(UPLOAD_PATH, "integrations");
const GITHUB_TOKEN_PATH = path.join(INTEGRATIONS_DIR, "github.json");

if (!fs.existsSync(INTEGRATIONS_DIR)) {
  try {
    fs.mkdirSync(INTEGRATIONS_DIR, { recursive: true });
  } catch (e) {}
}

function getGithubToken() {
  if (fs.existsSync(GITHUB_TOKEN_PATH)) {
    try {
      const data = JSON.parse(fs.readFileSync(GITHUB_TOKEN_PATH, 'utf8'));
      if (data && data.token && typeof data.token === 'string' && data.token.trim().length > 0) {
        return data.token.trim();
      }
    } catch(e) {}
  }
  return process.env.GITHUB_PAT || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null;
}

function saveGithubToken(token) {
  if (!fs.existsSync(INTEGRATIONS_DIR)) {
    fs.mkdirSync(INTEGRATIONS_DIR, { recursive: true });
  }
  fs.writeFileSync(GITHUB_TOKEN_PATH, JSON.stringify({ token: (token || "").trim() }));
}

function getHeaders(token) {
  const t = token || getGithubToken();
  return {
    Authorization: `Bearer ${t}`,
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "LootOps-Storage-Server/1.0"
  };
}

async function fetchGithubRepos() {
  const token = getGithubToken();
  if (!token) throw new Error("GitHub token not found. Please connect your GitHub account.");

  try {
    const res = await axios.get("https://api.github.com/user/repos?per_page=100&sort=updated", {
      headers: getHeaders(token)
    });
    return res.data;
  } catch (err) {
    const msg = err.response?.data?.message || err.message;
    throw new Error(`Failed to fetch repositories from GitHub: ${msg}`);
  }
}

async function fetchGithubBranches(repoFullName) {
  const token = getGithubToken();
  if (!token) throw new Error("GitHub token not found. Please connect your GitHub account.");

  try {
    const res = await axios.get(`https://api.github.com/repos/${repoFullName}/branches?per_page=100`, {
      headers: getHeaders(token)
    });
    return res.data;
  } catch (err) {
    const msg = err.response?.data?.message || err.message;
    throw new Error(`Failed to fetch branches for ${repoFullName}: ${msg}`);
  }
}

async function exchangeCodeForToken(code) {
  const clientId = process.env.GITHUB_CLIENT_ID;
  const clientSecret = process.env.GITHUB_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error("GITHUB_CLIENT_ID or GITHUB_CLIENT_SECRET is missing in .env.local");
  }

  const res = await axios.post("https://github.com/login/oauth/access_token", {
    client_id: clientId,
    client_secret: clientSecret,
    code
  }, {
    headers: { 
      Accept: "application/json",
      "User-Agent": "LootOps-Storage-Server/1.0"
    }
  });

  if (res.data.error) {
    throw new Error(res.data.error_description || res.data.error);
  }

  saveGithubToken(res.data.access_token);
  return res.data.access_token;
}

async function createGithubWebhook(repoFullName, webhookUrl) {
  const token = getGithubToken();
  if (!token) throw new Error("GitHub token not found. Please connect GitHub first.");

  try {
    const res = await axios.post(`https://api.github.com/repos/${repoFullName}/hooks`, {
      name: "web",
      active: true,
      events: ["push"],
      config: {
        url: webhookUrl,
        content_type: "json",
        insecure_ssl: "0"
      }
    }, {
      headers: getHeaders(token)
    });
    return res.data;
  } catch (err) {
    const ghError = err.response?.data;
    if (ghError?.errors?.find(e => e.message?.includes("already exists"))) {
      return { success: true, message: "Webhook already registered on this repository!" };
    }
    if (err.response?.status === 404) {
      throw new Error(`Repository "${repoFullName}" not found or your token lacks access.`);
    }
    if (err.response?.status === 403 || err.response?.status === 401) {
      throw new Error(`Permission denied. Your GitHub token needs 'admin:repo_hook' and 'repo' scope.`);
    }
    throw new Error(`Failed to create webhook: ${ghError?.message || err.message}`);
  }
}

async function scanGithubRepo(repoFullName, branch = "main", rootDir = "") {
  const token = getGithubToken();
  if (!token) throw new Error("GitHub token not found");

  const pathUrl = rootDir && rootDir !== "./" ? rootDir.replace(/^\.\//, "") : "";
  const url = `https://api.github.com/repos/${repoFullName}/contents/${pathUrl}?ref=${branch}`;

  try {
    const res = await axios.get(url, {
      headers: getHeaders(token)
    });

    const files = Array.isArray(res.data) ? res.data : [res.data];
    const fileNames = files.map(f => f.name);

    let framework = "static";
    let installCmd = "";
    let buildCmd = "";
    let startCmd = "";

    if (fileNames.includes("package.json")) {
      const pkgFile = files.find(f => f.name === "package.json");
      if (pkgFile && pkgFile.download_url) {
        const pkgRes = await axios.get(pkgFile.download_url);
        const pkg = pkgRes.data;
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        
        if (deps.next) framework = "nextjs";
        else if (deps.astro) framework = "astro";
        else if (deps.react || deps["react-dom"]) framework = "react";
        else if (deps.vue) framework = "vue";
        else if (deps.express) framework = "express";
        else if (deps.vite) framework = "vite";
        else framework = "node";

        installCmd = "npm install";
        if (framework !== "node" && framework !== "express") {
          buildCmd = pkg.scripts?.build ? "npm run build" : "";
        }
        startCmd = pkg.scripts?.start ? "npm start" : (framework === "node" ? `node ${pkg.main || "index.js"}` : "");
      }
    } else if (fileNames.some(f => f.toLowerCase() === "dockerfile")) {
      framework = "docker";
    } else if (fileNames.includes("requirements.txt") || fileNames.includes("manage.py")) {
      framework = "python";
      installCmd = "pip install -r requirements.txt";
    }

    return { framework, installCmd, buildCmd, startCmd };
  } catch (err) {
    throw new Error(`Failed to scan repository: ${err.message}`);
  }
}

async function createRepoWithFiles({ repoName, description = "", isPrivate = false, files = [], htmlContent = "" }) {
  const token = getGithubToken();
  if (!token) throw new Error("GitHub is not connected. Please connect your GitHub account or Personal Access Token (PAT) first.");

  const headers = getHeaders(token);

  // 1. Get authenticated user login
  let username = "";
  try {
    const userRes = await axios.get("https://api.github.com/user", { headers });
    username = userRes.data?.login;
  } catch (err) {
    const msg = err.response?.data?.message || err.message;
    throw new Error(`GitHub Authentication failed: ${msg}. Please re-connect GitHub or verify your token.`);
  }

  // 2. Sanitize repository name
  let cleanName = (repoName || "html-project").replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  if (!cleanName) cleanName = `project-${Date.now()}`;

  // 3. Create repository on GitHub
  let repo;
  try {
    const createRes = await axios.post("https://api.github.com/user/repos", {
      name: cleanName,
      description: description || "Deployed via LootOps Storage Cloud",
      private: Boolean(isPrivate),
      auto_init: true
    }, { headers });
    repo = createRes.data;
  } catch (err) {
    const errorData = err.response?.data;
    const ghMsg = errorData?.message || err.message || "";
    const fieldErrors = Array.isArray(errorData?.errors) 
      ? errorData.errors.map(e => e.message || e.field || JSON.stringify(e)).join(", ") 
      : "";
    const isDuplicate = ghMsg.includes("already exists") || 
      fieldErrors.includes("already exists") || 
      (errorData?.errors && errorData.errors.some(e => (e.message || "").toLowerCase().includes("already exists")));

    if (isDuplicate) {
      cleanName = `${cleanName}-${Math.floor(1000 + Math.random() * 9000)}`;
      try {
        const retryRes = await axios.post("https://api.github.com/user/repos", {
          name: cleanName,
          description: description || "Deployed via LootOps Storage Cloud",
          private: Boolean(isPrivate),
          auto_init: true
        }, { headers });
        repo = retryRes.data;
      } catch (retryErr) {
        const retryData = retryErr.response?.data;
        const retryMsg = retryData?.message || retryErr.message;
        throw new Error(`Failed to create GitHub repository with name "${cleanName}": ${retryMsg}`);
      }
    } else {
      const detailed = fieldErrors ? `${ghMsg} (${fieldErrors})` : ghMsg;
      throw new Error(`Failed to create GitHub repository: ${detailed}`);
    }
  }

  const branch = repo.default_branch || "main";

  // 4. Prepare file list
  const filesToCommit = [...files];
  if (htmlContent && !filesToCommit.some(f => (f.path === "index.html" || f.path === "./index.html"))) {
    filesToCommit.push({ path: "index.html", content: htmlContent });
  }

  if (filesToCommit.length === 0) {
    filesToCommit.push({ path: "index.html", content: "<!DOCTYPE html>\n<html>\n<head><title>Deployed with LootOps</title></head>\n<body>\n  <h1>Welcome to " + (cleanName || "My Project") + "</h1>\n</body>\n</html>" });
  }

  // Allow GitHub repository initialization to resolve
  await new Promise(r => setTimeout(r, 2000));

  // 5. Commit each file to the new repo
  for (const f of filesToCommit) {
    try {
      const rawPath = String(f.path || "").replace(/^[./\\]+/, "").replace(/\\/g, "/");
      if (!rawPath) continue;
      
      const encodedPath = rawPath.split("/").map(encodeURIComponent).join("/");
      const contentBase64 = Buffer.isBuffer(f.content)
        ? f.content.toString("base64")
        : Buffer.from(typeof f.content === "string" ? f.content : String(f.content || ""), "utf8").toString("base64");

      // Check if file already exists (e.g. README.md) to obtain its SHA
      let sha = undefined;
      try {
        const checkRes = await axios.get(`https://api.github.com/repos/${repo.full_name}/contents/${encodedPath}?ref=${branch}`, { headers });
        if (checkRes.data && checkRes.data.sha) {
          sha = checkRes.data.sha;
        }
      } catch (e) {}

      const commitPayload = {
        message: `Add ${rawPath} via LootOps`,
        content: contentBase64,
        branch
      };
      if (sha) commitPayload.sha = sha;

      await axios.put(`https://api.github.com/repos/${repo.full_name}/contents/${encodedPath}`, commitPayload, { headers });
      await new Promise(r => setTimeout(r, 200)); // debounce between file uploads
    } catch (commitErr) {
      console.error(`Failed to commit file ${f.path}:`, commitErr.response?.data || commitErr.message);
    }
  }

  return {
    success: true,
    repoName: repo.name,
    repoFullName: repo.full_name,
    repoUrl: repo.clone_url,
    htmlUrl: repo.html_url,
    branch,
    isPrivate: repo.private
  };
}

module.exports = {
  getGithubToken,
  saveGithubToken,
  fetchGithubRepos,
  fetchGithubBranches,
  exchangeCodeForToken,
  createGithubWebhook,
  scanGithubRepo,
  createRepoWithFiles
};

