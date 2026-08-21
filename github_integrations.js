const fs = require('fs');
const path = require('path');
const axios = require('axios');

const UPLOAD_PATH = process.env.UPLOAD_PATH || path.join(require('os').homedir(), "Media-Downloader");
const INTEGRATIONS_DIR = path.join(UPLOAD_PATH, "integrations");
const GITHUB_TOKEN_PATH = path.join(INTEGRATIONS_DIR, "github.json");

if (!fs.existsSync(INTEGRATIONS_DIR)) {
  fs.mkdirSync(INTEGRATIONS_DIR, { recursive: true });
}

function getGithubToken() {
  if (fs.existsSync(GITHUB_TOKEN_PATH)) {
    try {
      const data = JSON.parse(fs.readFileSync(GITHUB_TOKEN_PATH, 'utf8'));
      return data.token || null;
    } catch(e) {
      return null;
    }
  }
  return null;
}

function saveGithubToken(token) {
  fs.writeFileSync(GITHUB_TOKEN_PATH, JSON.stringify({ token }));
}

async function fetchGithubRepos() {
  const token = getGithubToken();
  if (!token) throw new Error("GitHub token not found");

  try {
    const res = await axios.get("https://api.github.com/user/repos?per_page=100&sort=updated", {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github.v3+json"
      }
    });
    return res.data;
  } catch (err) {
    throw new Error("Failed to fetch repositories from GitHub");
  }
}

async function fetchGithubBranches(repoFullName) {
  const token = getGithubToken();
  if (!token) throw new Error("GitHub token not found");

  try {
    const res = await axios.get(`https://api.github.com/repos/${repoFullName}/branches?per_page=100`, {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github.v3+json"
      }
    });
    return res.data;
  } catch (err) {
    throw new Error(`Failed to fetch branches for ${repoFullName}`);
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
    headers: { Accept: "application/json" }
  });

  if (res.data.error) {
    throw new Error(res.data.error_description || res.data.error);
  }

  saveGithubToken(res.data.access_token);
  return res.data.access_token;
}

async function createGithubWebhook(repoFullName, webhookUrl) {
  // Try OAuth token first, fall back to PAT from .env
  const oauthToken = getGithubToken();
  const patToken = process.env.GITHUB_PAT;
  const token = oauthToken || patToken;
  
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
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github.v3+json"
      }
    });
    return res.data;
  } catch (err) {
    const ghError = err.response?.data;
    // If hook already exists, that's fine
    if (ghError?.errors?.find(e => e.message?.includes("already exists"))) {
      return { success: true, message: "Webhook already registered on this repository!" };
    }
    // Clear message for permission issues
    if (err.response?.status === 404) {
      throw new Error(`Repository "${repoFullName}" not found or your token lacks access. Make sure the repo exists and you have admin rights.`);
    }
    if (err.response?.status === 403 || err.response?.status === 401) {
      throw new Error(`Permission denied. Your GitHub token needs 'admin:repo_hook' scope. Please re-connect GitHub by clicking the Connect GitHub button.`);
    }
    throw new Error(`Failed to create webhook: ${ghError?.message || err.message}`);
  }
}

async function scanGithubRepo(repoFullName, branch = "main", rootDir = "") {
  const token = getGithubToken() || process.env.GITHUB_PAT;
  if (!token) throw new Error("GitHub token not found");

  const pathUrl = rootDir && rootDir !== "./" ? rootDir.replace(/^\.\//, "") : "";
  const url = `https://api.github.com/repos/${repoFullName}/contents/${pathUrl}?ref=${branch}`;

  try {
    const res = await axios.get(url, {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github.v3+json"
      }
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
  const token = getGithubToken() || process.env.GITHUB_PAT;
  if (!token) throw new Error("GitHub is not connected. Please connect your GitHub account first.");

  // 1. Get authenticated user login
  const userRes = await axios.get("https://api.github.com/user", {
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github.v3+json"
    }
  });
  const username = userRes.data.login;

  // 2. Sanitize repository name
  let cleanName = (repoName || "html-project").replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  if (!cleanName) cleanName = `html-app-${Date.now()}`;

  // 3. Create repository on GitHub
  let repo;
  try {
    const createRes = await axios.post("https://api.github.com/user/repos", {
      name: cleanName,
      description: description || "Deployed via LootOps Storage Cloud",
      private: Boolean(isPrivate),
      auto_init: true
    }, {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github.v3+json"
      }
    });
    repo = createRes.data;
  } catch (err) {
    const ghError = err.response?.data?.message || err.message;
    if (ghError.includes("name already exists")) {
      cleanName = `${cleanName}-${Math.floor(1000 + Math.random() * 9000)}`;
      const retryRes = await axios.post("https://api.github.com/user/repos", {
        name: cleanName,
        description: description || "Deployed via LootOps Storage Cloud",
        private: Boolean(isPrivate),
        auto_init: true
      }, {
        headers: {
          Authorization: `token ${token}`,
          Accept: "application/vnd.github.v3+json"
        }
      });
      repo = retryRes.data;
    } else {
      throw new Error(`Failed to create GitHub repository: ${ghError}`);
    }
  }

  const branch = repo.default_branch || "main";

  // 4. Prepare file list
  const filesToCommit = [...files];
  if (htmlContent && !filesToCommit.some(f => f.path === "index.html")) {
    filesToCommit.push({ path: "index.html", content: htmlContent });
  }

  if (filesToCommit.length === 0) {
    filesToCommit.push({ path: "index.html", content: "<!DOCTYPE html>\n<html>\n<head><title>Deployed with LootOps</title></head>\n<body>\n  <h1>Welcome</h1>\n</body>\n</html>" });
  }

  // Small delay to allow GitHub repository initialization
  await new Promise(r => setTimeout(r, 1200));

  // 5. Commit each file to the new repo
  for (const f of filesToCommit) {
    try {
      const contentBase64 = Buffer.from(f.content, "utf8").toString("base64");
      await axios.put(`https://api.github.com/repos/${repo.full_name}/contents/${f.path}`, {
        message: `Add ${f.path} via LootOps`,
        content: contentBase64,
        branch
      }, {
        headers: {
          Authorization: `token ${token}`,
          Accept: "application/vnd.github.v3+json"
        }
      });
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
