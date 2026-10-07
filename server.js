const express = require("express");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { v4: uuidv4 } = require("uuid");
const multer = require("multer");
const cors = require("cors");
const helmet = require("helmet");
const fs = require("fs");
const path = require("path");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const { exec, spawn } = require("child_process");
const archiver = require("archiver");
const { fixWithAI } = require("./ai_engine");
const nodemailer = require("nodemailer");

const cookieParser = require("cookie-parser");
const speakeasy = require("speakeasy");
const qrcode = require("qrcode");
const os = require("os");
const osUtils = require("os-utils");
const cron = require("node-cron");
const envCandidates = [
  path.join(__dirname, ".env.local"),
  path.join(__dirname, ".env"),
  path.join(__dirname, "..", ".env.local"),
  path.join(__dirname, "..", ".env")
];
const foundEnv = envCandidates.find(p => fs.existsSync(p));
if (foundEnv) {
  require("dotenv").config({ path: foundEnv });
} else {
  require("dotenv").config();
}
const watchdog = require("./watchdog");
const projectWatchdog = require("./project_watchdog");
const exiftool = require("node-exiftool");
const exiftoolBin = require("dist-exiftool");
const deploymentEngine = require("./deployment_engine");
const analyticsEngine = require("./analytics_engine");
const githubIntegrations = require("./github_integrations");
const cloudflareManager = require("./cloudflare_manager");
const formsEngine = require("./forms_engine");
const notesEngine = require("./notes_engine");
const passwordsEngine = require("./passwords_engine");
const appsEngine = require("./apps_engine");
const createLfsRouter = require("./lfs_server");
const systemConfig = require("./system_config");
const sleepWakeManager = require("./sleep_wake_manager");


const app = express();
app.use(cookieParser());

// =====================
// SECURITY & MIDDLEWARE
// =====================
app.use(helmet({
  crossOriginResourcePolicy: false,
  frameguard: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net"],
      imgSrc: ["'self'", "data:", "blob:", "https:", "http:"],
      mediaSrc: ["'self'", "data:", "blob:", "https:", "http:"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "https://cdnjs.cloudflare.com"],
      connectSrc: ["'self'", "https:", "http:"],
      frameSrc: ["'self'", "https:", "http:"],
      frameAncestors: ["*"],
    }
  }
}));

let dynamicOrigins = []; // Loaded later from db.json

// Helper to reliably identify any localhost / local network origin
function isLocalhostOrigin(origin) {
  if (!origin) return true;
  if (
    origin === "null" ||
    origin.startsWith("file://") ||
    origin.startsWith("chrome-extension://") ||
    origin.startsWith("moz-extension://")
  ) {
    return true;
  }
  try {
    const url = new URL(origin);
    const host = url.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".local") ||
      /^192\.168\.\d+\.\d+$/.test(host) ||
      /^10\.\d+\.\d+\.\d+$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(host)
    );
  } catch (e) {
    return (
      origin.includes("localhost") ||
      origin.includes("127.0.0.1") ||
      origin.includes("0.0.0.0") ||
      origin.includes("[::1]")
    );
  }
}

// Dynamic CORS configuration
app.use(cors((req, callback) => {
  // Allow all origins for public form submissions and public app hosted/subscriber endpoints
  if (req.path && (req.path.startsWith('/api/forms/submit') || req.path.startsWith('/api/hosted/'))) {
    return callback(null, {
      origin: true,
      credentials: true,
      methods: ["GET", "POST", "DELETE", "PUT", "PATCH", "OPTIONS", "HEAD"],
      allowedHeaders: [
        "Content-Type",
        "x-api-key",
        "Authorization",
        "x-mfa-token",
        "Accept",
        "Origin",
        "X-Requested-With",
        "*"
      ]
    });
  }

  // Standard CORS for all other endpoints
  callback(null, {
    origin: function (origin, cb) {
      if (!origin) return cb(null, true); 

      // Always allow ALL localhost variants, any port, any protocol, local LAN IPs, and browser extensions
      if (isLocalhostOrigin(origin)) {
        return cb(null, true);
      }
      
      // If no custom allowedOrigins configured, permit all
      if (!dynamicOrigins || dynamicOrigins.length === 0) return cb(null, true); 
      
      // Always allow the backend's own domain and primary domains
      try {
        const baseUrl = process.env.SERVER_BASE_URL || "https://storage.lootops.me";
        if (origin === baseUrl || origin.endsWith("lootops.me") || origin.endsWith("subhanh.com") || origin.endsWith("subhan.tech")) {
          return cb(null, true);
        }
      } catch(e) {}
      
      // Check against dynamicOrigins (ignoring trailing slashes)
      const normalizedOrigin = origin.replace(/\/$/, "");
      const allowed = dynamicOrigins.some(o => o.replace(/\/$/, "") === normalizedOrigin);
      
      if (allowed) {
        return cb(null, true);
      }
      
      console.error('CORS Error: Origin not allowed:', origin, 'for path:', req.path);
      cb(null, false);
    },
    credentials: true,
    methods: ["GET", "POST", "DELETE", "PUT", "PATCH", "OPTIONS", "HEAD"],
    allowedHeaders: [
      "Content-Type",
      "x-api-key",
      "Authorization",
      "x-mfa-token",
      "Accept",
      "Origin",
      "X-Requested-With",
      "Cache-Control",
      "Pragma",
      "Range",
      "User-Agent",
      "baggage",
      "sentry-trace",
      "*"
    ],
    exposedHeaders: ["Content-Range", "X-Content-Range", "Accept-Ranges", "Content-Length"]
  });
}));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// =====================
// CONFIG
// =====================
const PORT = process.env.PORT || 5000;
const UPLOAD_PATH = process.env.UPLOAD_PATH || (process.platform === 'win32' ? require('path').join(__dirname, '../uploads') : "/var/www/storage/uploads");
const BASE_URL = process.env.SERVER_BASE_URL || "https://storage.lootops.me";
let API_KEY = process.env.API_KEY || "sh202620252009sh";
if (API_KEY === "sh202620252009sh") {
  console.warn("⚠️ WARNING: Using default weak API_KEY. Auto-generating a secure fallback key.");
  API_KEY = crypto.randomBytes(32).toString('hex');
}

// =====================
// EMAIL CONFIG
// =====================
let transporter = null;
if (process.env.SMTP_ENABLED === "true") {
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: parseInt(process.env.SMTP_PORT) || 587,
    secure: process.env.SMTP_SECURE === "true",
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

function sendSystemAlertEmail(title, message, emoji = "🚨", eventType = null) {
  sendDiscordAlert(title, message, emoji, eventType).catch(()=> {});

  if (!transporter) return;
  const db = readDb();
  const settings = db.settings || {};
  if (settings.emailNotificationsEnabled === false) return;
  // Per-event check
  if (eventType && settings.notificationPreferences) {
    if (settings.notificationPreferences[eventType] === false) return;
  }

  const emails = settings.notificationEmails || [process.env.ADMIN_EMAIL].filter(Boolean);
  if (emails.length === 0) return;

  const mailOptions = {
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: emails.join(", "),
    subject: `${emoji} System Alert: ${title}`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 40px 20px; background-color: #f1f5f9; color: #334155; text-align: center;">
        <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; padding: 30px; border-radius: 16px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -1px rgba(0, 0, 0, 0.06);">
          <div style="background-color: #e0e7ff; height: 60px; width: 60px; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 20px auto;">
            <span style="font-size: 30px;">${emoji}</span>
          </div>
          <h2 style="color: #4f46e5; font-weight: 800; font-size: 24px; margin-bottom: 10px; margin-top: 0;">${title}</h2>
          <p style="color: #64748b; font-size: 16px; margin-bottom: 30px; line-height: 1.5;">${message}</p>
          <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; text-align: left; margin-bottom: 30px;">
            <p style="margin: 0;"><strong style="color: #0f172a; width: 100px; display: inline-block;">Time:</strong> <span style="color: #475569;">${new Date().toLocaleString()}</span></p>
          </div>
          <a href="https://storage.lootops.me" style="display: inline-block; background-color: #4f46e5; color: #ffffff; font-weight: 600; font-size: 16px; text-decoration: none; padding: 14px 28px; border-radius: 8px; transition: background-color 0.2s;">Go to Dashboard</a>
        </div>
      </div>
    `
  };

  transporter.sendMail(mailOptions, (error) => {
    if (error) console.error("❌ Error sending alert email:", error);
  });
}

async function sendDiscordAlert(title, message, emoji = "🚨", eventType = null) {
  const db = readDb();
  
  if (db.settings?.discordNotificationsEnabled === false) return;
  
  if (eventType && db.settings?.notificationPreferences) {
    if (db.settings.notificationPreferences[eventType] === false) return;
  }

  const webhookUrl = db.settings?.discordWebhookUrl || process.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) return;

  // Clean HTML from message for discord (e.g. <br> to \n, <code> to `)
  let cleanMessage = message.replace(/<br\s*\/?>/gi, '\n');
  cleanMessage = cleanMessage.replace(/<\/?code>/gi, '`');
  cleanMessage = cleanMessage.replace(/<[^>]+>/g, '');

  const payload = {
    embeds: [
      {
        title: `${emoji} System Alert: ${title}`,
        description: cleanMessage,
        color: 0x4f46e5,
        footer: {
          text: `LootOps Storage Server • ${new Date().toLocaleString()}`
        }
      }
    ]
  };

  try {
    const axios = require("axios");
    await axios.post(webhookUrl, payload, { timeout: 3000 });
  } catch (err) {
    console.error("❌ Discord webhook failed:", err.message);
  }
}

global.sendAppEmailAlert = ({ to, subject, title, message, fields, appUrl }) => {
  if (!transporter) return;
  const emails = Array.isArray(to) ? to : [to];
  if (emails.length === 0) return;

  const mailOptions = {
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: emails.join(", "),
    subject: `🚨 ${subject}`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 30px 20px; background-color: #f1f5f9; color: #334155; text-align: center;">
        <div style="max-width: 580px; margin: 0 auto; background-color: #ffffff; padding: 25px; border-radius: 16px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
          <h2 style="color: #4f46e5; font-weight: 800; font-size: 20px; margin-top: 0;">${title}</h2>
          <p style="color: #64748b; font-size: 15px; line-height: 1.5;">${message || ''}</p>
          ${fields && fields.length ? `
            <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 15px; text-align: left; margin: 20px 0;">
              ${fields.map(f => `<p style="margin: 4px 0; font-size: 13px;"><strong style="color: #0f172a;">${f.name}:</strong> <span style="color: #475569;">${f.value}</span></p>`).join("")}
            </div>
          ` : ''}
          ${appUrl ? `<a href="${appUrl}" style="display: inline-block; background-color: #4f46e5; color: #ffffff; font-weight: 600; font-size: 14px; text-decoration: none; padding: 12px 24px; border-radius: 8px; margin-top: 10px;">Open App</a>` : ''}
        </div>
      </div>
    `
  };

  transporter.sendMail(mailOptions, (error) => {
    if (error) console.error("❌ Error sending app alert email:", error);
  });
};

// =====================
// SYSTEM PRE-FLIGHT CHECKS (ffmpeg & sharp)
// =====================
let sharp;
try {
  sharp = require("sharp");
  console.log("⚡ Sharp image processing library loaded successfully.");
} catch (e) {
  console.warn("⚠️ Sharp not found. Image optimization and WebP generation will be disabled.");
}

let ffmpegPath = null;
exec("ffmpeg -version", (err) => {
  if (!err) {
    ffmpegPath = "ffmpeg";
    console.log("⚡ FFmpeg binary detected. Video compression features enabled.");
  } else {
    console.warn("⚠️ FFmpeg binary not found on path. Video compression features will be skipped.");
  }
});

// =====================
// MIDDLEWARE
// =====================

// CUSTOM DOMAIN / PAGES MIDDLEWARE
app.use((req, res, next) => {
  let host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host) return next();
  
  // Strip port if present
  if (host.includes(':')) {
    host = host.split(':')[0];
  } if (!host) return next();
  
  if (req.path.startsWith('/api/') || req.path.startsWith('/_next/')) {
    return next();
  }

  const appsEngine = require('./apps_engine');
  const apps = appsEngine.getApps();
  const matchedApp = apps.find(a => 
    (a.customDomain && a.customDomain === host) || 
    (`${a.subdomain}.${a.baseDomain || 'lootops.me'}` === host)
  );

  if (matchedApp) {
    // Immediate handler for browser tab favicons / app icons (Server Logo default)
    if (
      req.path === '/favicon.ico' || 
      req.path === '/favicon.svg' || 
      req.path === '/favicon.png' || 
      req.path === '/logo.png' || 
      req.path === '/apple-touch-icon.png' ||
      req.path === '/apple-touch-icon-precomposed.png'
    ) {
      return appsEngine.serveAppFavicon(matchedApp, req, res);
    }

    const pages = appsEngine.getAppPages(matchedApp.id) || [];

    // Case 1: No pages hosted yet -> Render stunning "Coming Soon" page
    if (pages.length === 0) {
      res.setHeader('Content-Type', 'text/html');
      const baseDomain = matchedApp.baseDomain || 'lootops.me';
      const fullDomain = `${matchedApp.subdomain}.${baseDomain}`;
      const fullUrl = `https://${fullDomain}`;
      return res.send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>${matchedApp.name || 'App'} — Coming Soon</title>
          <link rel="icon" type="image/png" href="/logo.png">
          <link rel="icon" type="image/png" href="/favicon.png">
          <link rel="icon" type="image/svg+xml" href="/favicon.svg">
          <link rel="shortcut icon" href="/favicon.ico">
          <link rel="apple-touch-icon" href="/logo.png">
          <link rel="preconnect" href="https://fonts.googleapis.com">
          <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
          <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
          <style>
            * { box-sizing: border-box; margin: 0; padding: 0; }
            body {
              font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
              background: linear-gradient(135deg, #f8fafc 0%, #eef2ff 50%, #f0f9ff 100%);
              min-height: 100vh;
              display: flex;
              align-items: center;
              justify-content: center;
              color: #0f172a;
              padding: 24px;
              position: relative;
              overflow-x: hidden;
            }
            .ambient-blob-1 {
              position: absolute;
              top: -100px;
              left: 50%;
              transform: translateX(-50%);
              width: 600px;
              height: 350px;
              background: radial-gradient(circle, rgba(99, 102, 241, 0.15) 0%, rgba(216, 180, 254, 0.1) 60%, transparent 100%);
              border-radius: 50%;
              filter: blur(50px);
              pointer-events: none;
            }
            .ambient-blob-2 {
              position: absolute;
              bottom: -50px;
              right: -50px;
              width: 320px;
              height: 320px;
              background: radial-gradient(circle, rgba(56, 189, 248, 0.15) 0%, transparent 70%);
              border-radius: 50%;
              filter: blur(50px);
              pointer-events: none;
            }
            .card {
              max-width: 540px;
              width: 100%;
              background: rgba(255, 255, 255, 0.92);
              backdrop-filter: blur(24px);
              -webkit-backdrop-filter: blur(24px);
              border: 1px solid rgba(255, 255, 255, 0.8);
              border-radius: 32px;
              padding: 48px 36px;
              text-align: center;
              box-shadow: 0 25px 70px -15px rgba(79, 70, 229, 0.12), 0 0 0 1px rgba(226, 232, 240, 0.6);
              position: relative;
              z-index: 10;
            }
            .badge {
              display: inline-flex;
              align-items: center;
              gap: 8px;
              padding: 6px 16px;
              border-radius: 9999px;
              background: #eef2ff;
              border: 1px solid #e0e7ff;
              color: #4338ca;
              font-size: 11px;
              font-weight: 800;
              margin-bottom: 24px;
              letter-spacing: 0.5px;
              text-transform: uppercase;
            }
            .pulse-dot {
              width: 8px;
              height: 8px;
              background: #10b981;
              border-radius: 50%;
              box-shadow: 0 0 10px #10b981;
              animation: pulse 2s infinite;
            }
            @keyframes pulse {
              0% { transform: scale(0.95); opacity: 0.8; }
              50% { transform: scale(1.25); opacity: 1; }
              100% { transform: scale(0.95); opacity: 0.8; }
            }
            .icon-box {
              width: 76px;
              height: 76px;
              margin: 0 auto 20px;
              border-radius: 24px;
              background: linear-gradient(135deg, #4f46e5, #9333ea);
              display: flex;
              align-items: center;
              justify-content: center;
              font-size: 34px;
              box-shadow: 0 12px 28px -6px rgba(79, 70, 229, 0.35);
              transition: transform 0.3s ease;
            }
            .icon-box:hover {
              transform: scale(1.05);
            }
            h1 {
              font-size: 34px;
              font-weight: 900;
              margin-bottom: 8px;
              letter-spacing: -0.8px;
              color: #0f172a;
            }
            .subdomain-badge {
              display: inline-flex;
              align-items: center;
              gap: 6px;
              background: #f8fafc;
              border: 1px solid #e2e8f0;
              border-radius: 9999px;
              padding: 6px 14px;
              font-size: 12px;
              font-weight: 600;
              color: #4f46e5;
              margin-bottom: 18px;
              text-decoration: none;
            }
            .subdomain-badge:hover {
              background: #f1f5f9;
            }
            p {
              color: #475569;
              font-size: 15px;
              line-height: 1.6;
              margin-bottom: 28px;
            }
            .features-grid {
              display: grid;
              grid-template-columns: repeat(3, 1fr);
              gap: 10px;
              margin-bottom: 28px;
              padding-top: 20px;
              border-top: 1px solid #f1f5f9;
            }
            .feature-pill {
              background: #f8fafc;
              border: 1px solid #f1f5f9;
              border-radius: 16px;
              padding: 12px 8px;
              font-size: 11px;
              font-weight: 700;
              color: #334155;
            }
            .feature-pill span {
              display: block;
              margin-bottom: 4px;
              font-size: 16px;
            }
            .status-pill {
              background: #ffffff;
              border: 1px solid #e2e8f0;
              border-radius: 18px;
              padding: 14px 18px;
              display: flex;
              align-items: center;
              justify-content: space-between;
              font-size: 12px;
              color: #334155;
              box-shadow: 0 2px 4px rgba(0,0,0,0.02);
            }
            .status-text {
              display: flex;
              align-items: center;
              gap: 8px;
              font-weight: 700;
              color: #0f172a;
            }
            .status-badge {
              background: #ecfdf5;
              border: 1px solid #a7f3d0;
              color: #059669;
              font-weight: 800;
              padding: 4px 10px;
              border-radius: 8px;
              font-size: 11px;
            }
            .footer-note {
              margin-top: 24px;
              font-size: 12px;
              color: #94a3b8;
              font-weight: 600;
            }
          </style>
        </head>
        <body>
          <div class="ambient-blob-1"></div>
          <div class="ambient-blob-2"></div>
          <div class="card">
            <div class="badge">
              <span class="pulse-dot"></span>
              Launching Soon
            </div>
            <div class="icon-box">🚀</div>
            <h1>${matchedApp.name || 'Application'}</h1>
            <a href="${fullUrl}" class="subdomain-badge">
              🌐 <span>${fullDomain}</span>
            </a>
            <p>We are currently crafting something extraordinary for <strong>${matchedApp.name || 'this app'}</strong>. The server is online and ready for launch.</p>
            
            <div id="subscribe-container" style="margin-bottom: 24px;">
              <form id="subscribe-form" style="display: flex; gap: 8px; max-width: 440px; margin: 0 auto;">
                <input 
                  type="email" 
                  id="subscriber-email" 
                  required 
                  placeholder="Enter your email to get notified..." 
                  style="flex: 1; background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 16px; padding: 12px 16px; font-size: 13px; color: #0f172a; outline: none; font-family: inherit; font-weight: 500;"
                />
                <button 
                  type="submit" 
                  id="subscribe-btn"
                  style="background: #4f46e5; color: #ffffff; border: none; border-radius: 16px; padding: 12px 20px; font-size: 13px; font-weight: 700; cursor: pointer; font-family: inherit; transition: all 0.2s; white-space: nowrap; box-shadow: 0 4px 12px rgba(79, 70, 229, 0.25);"
                >
                  Notify Me
                </button>
              </form>
              <div id="subscribe-success" style="display: none; background: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46; border-radius: 16px; padding: 12px 16px; font-size: 13px; font-weight: 700;">
                ✓ You're on the list! We'll notify you as soon as ${matchedApp.name || 'this app'} goes live.
              </div>
            </div>

            <div class="features-grid">
              <div class="feature-pill">
                <span>⚡</span> Edge CDN
              </div>
              <div class="feature-pill">
                <span>🔒</span> SSL Secure
              </div>
              <div class="feature-pill">
                <span>🟢</span> 99.9% Up
              </div>
            </div>

            <div class="status-pill">
              <span class="status-text">
                <span class="pulse-dot"></span>
                Server Online & Ready
              </span>
              <span class="status-badge">Active</span>
            </div>

            <div class="footer-note">✨ Powered by Lootops Cloud Hosting</div>
          </div>

          <script>
            const form = document.getElementById('subscribe-form');
            const emailInput = document.getElementById('subscriber-email');
            const btn = document.getElementById('subscribe-btn');
            const successBox = document.getElementById('subscribe-success');

            if (form) {
              form.addEventListener('submit', async (e) => {
                e.preventDefault();
                const email = emailInput.value.trim();
                if (!email) return;

                btn.disabled = true;
                btn.innerText = 'Subscribing...';

                try {
                  const res = await fetch('/api/hosted/${matchedApp.subdomain}/subscribe', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email })
                  });
                  const data = await res.json();
                  if (res.ok && data.success) {
                    form.style.display = 'none';
                    successBox.style.display = 'block';
                  } else {
                    btn.disabled = false;
                    btn.innerText = 'Notify Me';
                    alert(data.error || 'Failed to subscribe. Please try again.');
                  }
                } catch (err) {
                  btn.disabled = false;
                  btn.innerText = 'Notify Me';
                  alert('Network error. Please check your connection and try again.');
                }
              });
            }
          </script>
        </body>
        </html>
      `);
    }

    // Robust path normalization (handles with or without leading slash, trailing slash, casing)
    const norm = (p) => {
      if (!p) return '/';
      let clean = p.trim().replace(/\/+$/, '');
      if (!clean.startsWith('/')) clean = '/' + clean;
      return clean.toLowerCase();
    };

    const reqNorm = norm(req.path);
    let targetPage = pages.find(p => norm(p.path) === reqNorm);
    
    if (!targetPage) {
      if (pages.length === 1) {
        // Automatically send back/render that 1 page!
        targetPage = pages[0];
      } else if (reqNorm === '/' || reqNorm === '') {
        targetPage = pages.find(p => {
          const np = norm(p.path);
          return np === '/index' || np === '/index.html' || np === '/home' || np === '/';
        }) || pages[0];
      }
    }

    if (targetPage) {
      const type = (targetPage.type || '').toLowerCase();
      if (type === 'html') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        let html = targetPage.content || '';
        // Automatically inject app favicon if missing from HTML
        if (!html.includes('rel="icon"') && !html.includes("rel='icon'") && !html.includes('rel="shortcut icon"')) {
          const faviconTags = `\n    <!-- Auto-Injected App & Room Favicon (Server Logo) -->\n    <link rel="icon" type="image/png" href="/logo.png">\n    <link rel="icon" type="image/png" href="/favicon.png">\n    <link rel="icon" type="image/svg+xml" href="/favicon.svg">\n    <link rel="shortcut icon" href="/favicon.ico">\n    <link rel="apple-touch-icon" href="/logo.png">\n`;
          if (/<head[^>]*>/i.test(html)) {
            html = html.replace(/(<head[^>]*>)/i, `$1${faviconTags}`);
          } else if (/<html[^>]*>/i.test(html)) {
            html = html.replace(/(<html[^>]*>)/i, `$1\n<head>${faviconTags}</head>`);
          } else {
            html = `<head>${faviconTags}</head>\n` + html;
          }
        }
        return res.send(html);
      } else if (type === 'markdown') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        const { marked } = require('marked');
        const htmlContent = marked.parse(targetPage.content || '');
        return res.send(`
          <!DOCTYPE html>
          <html>
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <title>${targetPage.name || matchedApp.name || 'App'}</title>
            <link rel="icon" type="image/png" href="/logo.png">
            <link rel="icon" type="image/png" href="/favicon.png">
            <link rel="icon" type="image/svg+xml" href="/favicon.svg">
            <link rel="shortcut icon" href="/favicon.ico">
            <link rel="apple-touch-icon" href="/logo.png">
            <style>
              body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; padding: 2rem; max-width: 800px; margin: 0 auto; color: #333; }
              h1, h2, h3, h4, h5, h6 { margin-top: 1.5em; margin-bottom: 0.5em; }
              pre { background: #f6f8fa; padding: 16px; overflow: auto; border-radius: 6px; position: relative; }
              code { font-family: ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, Liberation Mono, monospace; background: #f6f8fa; padding: 0.2em 0.4em; border-radius: 3px; font-size: 85%; }
              pre code { background: transparent; padding: 0; }
              a { color: #0969da; text-decoration: none; }
            </style>
          </head>
          <body>
            ${htmlContent}
          </body>
          </html>
        `);
      } else if (type === 'txt' || type === 'text') {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.send(targetPage.content);
      } else {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.send(targetPage.content);
      }
    }

    // 404 Fallback with styled page
    return res.status(404).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <title>404 — Page Not Found</title>
        <link rel="icon" type="image/svg+xml" href="/favicon.svg">
        <link rel="alternate icon" href="/favicon.ico">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #0f172a; color: #fff; min-height: 100vh; display: flex; align-items: center; justify-content: center; text-align: center; padding: 20px; }
          .card { background: #1e293b; padding: 40px; border-radius: 24px; max-width: 480px; width: 100%; border: 1px solid #334155; }
          h1 { color: #f87171; margin-bottom: 12px; font-size: 28px; }
          p { color: #94a3b8; font-size: 14px; margin-bottom: 24px; line-height: 1.6; }
          a { display: inline-block; background: #3b82f6; color: #ffffff; padding: 10px 20px; border-radius: 12px; text-decoration: none; font-weight: bold; font-size: 13px; }
        </style>
      </head>
      <body>
        <div class="card">
          <h1>404 — Page Not Found</h1>
          <p>The requested path <code>${req.path}</code> was not found on <strong>${matchedApp.name}</strong>.</p>
          <a href="/">← Return to App Home</a>
        </div>
      </body>
      </html>
    `);
  }
  next();
});
// Trust the first proxy (nginx) so X-Forwarded-For is read correctly
// Required for express-rate-limit to work behind a reverse proxy
app.set("trust proxy", 1);

// (Duplicate CORS and body-parser middleware removed from here)

// RATE LIMITER (Uploads & Admin actions)
const vaultLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  validate: { xForwardedForHeader: false },
  message: { error: "Too many authentication attempts, please try again later." }
});
app.use("/api/vault", vaultLimiter);
app.use("/api/auth", vaultLimiter);


const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 15, // limit each IP to 15 requests per windowMs
  message: { error: "Too many authentication attempts, please try again later." }
});
app.use('/auth/login', authLimiter);
app.use('/auth/register', authLimiter);
app.use('/auth/update-password', authLimiter);

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  validate: { xForwardedForHeader: false }, // Suppress ERR_ERL_UNEXPECTED_X_FORWARDED_FOR behind nginx
  message: { error: "Too many requests, please try again later." }
});

const visitLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 1, // Only 1 email per hour per IP
  validate: { xForwardedForHeader: false }, // Suppress ERR_ERL_UNEXPECTED_X_FORWARDED_FOR behind nginx
  message: { success: false, message: "Too many visits" }
});

// =====================
// LOCAL DATABASE (db.json)
// =====================
const DB_PATH = path.join(UPLOAD_PATH, "db.json");

// =====================
// IN-MEMORY DB CACHE (Fix #1)
// readDb() was hitting disk on every request. Now it serves from RAM.
// Cache is invalidated whenever writeDb() is called.
// =====================
let _dbCache = null;

function _applyDbDefaults(data) {
  if (!data.files) data.files = {};
  if (!data.logs) data.logs = [];
  if (!data.shares) data.shares = {};
  if (!data.users) data.users = {};
  if (!data.invites) data.invites = {};
  if (!data.folders) data.folders = {};
  if (!data.trash) data.trash = {};
  if (!data.vaults) data.vaults = {};
  if (!data.webhookUrl) data.webhookUrl = "";
  if (!data.mfaCodes) data.mfaCodes = {};
  if (!data.analytics) data.analytics = { totalUploads: 0, totalDownloads: 0, dailyStats: {} };
  if (data.settings?.notificationsEnabled !== undefined) {
    data.settings.emailNotificationsEnabled = data.settings.notificationsEnabled;
    delete data.settings.notificationsEnabled;
  }
  if (!data.settings) data.settings = { allowedOrigins: [], allowedEmails: ["setupg98@gmail.com", "support@subhanh.com", "support@subhan.tech"], notificationEmails: ["support@subhanh.com", "support@subhan.tech"], emailNotificationsEnabled: true, discordNotificationsEnabled: true, customBaseUrl: "" };
  if (!data.settings.allowedEmails) data.settings.allowedEmails = ["setupg98@gmail.com", "support@subhanh.com", "support@subhan.tech"];
  if (!data.settings.notificationEmails) data.settings.notificationEmails = ["support@subhanh.com", "support@subhan.tech"];
  if (data.settings.emailNotificationsEnabled === undefined) data.settings.emailNotificationsEnabled = true;
  if (data.settings.discordNotificationsEnabled === undefined) data.settings.discordNotificationsEnabled = true;
  if (data.settings.customBaseUrl === undefined) data.settings.customBaseUrl = "";
  if (!data.settings.notificationPreferences) data.settings.notificationPreferences = {
    onUpload: true,
    onDelete: true,
    onLogin: true,
    onDownload: false,
    onShare: true,
  };
  // Auto-migrate legacy allowedEmails to the new users object as super_admins
  if (data.settings.allowedEmails && Array.isArray(data.settings.allowedEmails)) {
    data.settings.allowedEmails.forEach(email => {
      if (!data.users[email]) {
        data.users[email] = { email, role: "super_admin", createdAt: new Date().toISOString() };
      }
    });
  }
  return data;
}

function readDb() {
  if (_dbCache) return _dbCache; // Serve from RAM — no disk I/O
  const defaultDb = {
    files: {}, logs: [], shares: {}, users: {}, security: {}, invites: {}, folders: {}, trash: {}, vaults: {}, webhookUrl: "", mfaCodes: {}, analytics: { totalUploads: 0, totalDownloads: 0, dailyStats: {} }, settings: { allowedOrigins: [], allowedEmails: ["setupg98@gmail.com", "support@subhanh.com", "support@subhan.tech"], notificationEmails: ["support@subhanh.com", "support@subhan.tech"], notificationsEnabled: true, customBaseUrl: "" }
  };
  if (!fs.existsSync(DB_PATH)) {
    _dbCache = defaultDb;
    return _dbCache;
  }
  try {
    const data = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
    _applyDbDefaults(data);
    _dbCache = data;
    return _dbCache;
  } catch (e) {
    return defaultDb;
  }
}

// Load dynamic origins into memory initially
try {
  const db = readDb();
  dynamicOrigins = db.settings?.allowedOrigins || [];
} catch(e) {}

// Fix #4: skipCacheRebuild flag — metadata-only writes (analytics, tags, notes)
// don't need to rescan all files on disk.
function writeDb(data, { skipCacheRebuild = false } = {}) {
  _dbCache = data; // Keep cache in sync immediately
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), "utf8");
  if (!skipCacheRebuild && typeof rebuildFileCache === "function") {
    rebuildFileCache().catch(err => console.error("Cache rebuild failed in writeDb:", err));
  }
}

// Convenience: write db without triggering a file cache rebuild
function writeDbMeta(data) {
  return writeDb(data, { skipCacheRebuild: true });
}

async function triggerWebhook(event, details) {
  const db = readDb();
  if (!db.webhookUrl) return;

  try {
    const axios = require("axios");
    const payload = {
      event,
      timestamp: new Date().toISOString(),
      details
    };
    await axios.post(db.webhookUrl, payload, { timeout: 3000 });
  } catch (err) {
    console.error("Webhook trigger failed:", err.message);
  }
}

function logEvent(event, details) {
  const db = readDb();
  db.logs.unshift({
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    event,
    details
  });
  if (db.logs.length > 500) db.logs.pop(); // Keep last 500 logs
  writeDb(db);

  // Trigger Webhook in background
  triggerWebhook(event, details).catch(() => { });
}

// =====================
// TOKEN VERIFICATION CACHE (Fix #3)
// verifyIdToken() is called on every authenticated request.
// This cache avoids redundant Firebase SDK calls for the same token.
// TTL = 5 minutes. Max 500 entries to prevent unbounded memory growth.
// =====================
const _tokenCache = new Map(); // token -> { decoded, expiresAt }

async function getCachedVerifiedToken(token) {
  const now = Date.now();
  const cached = _tokenCache.get(token);
  if (cached && cached.expiresAt > now) return cached.decoded;

  const decoded = jwt.verify(token, process.env.JWT_SECRET || "default_secret");
  _tokenCache.set(token, { decoded, expiresAt: now + 5 * 60 * 1000 });

  // Evict oldest entry if cache is too large
  if (_tokenCache.size > 500) {
    _tokenCache.delete(_tokenCache.keys().next().value);
  }

  return decoded;
}

// AUTH MIDDLEWARE — Verifies Firebase ID tokens or API Keys
const requireAuth = async (req, res, next) => {

  // 1. Check for API Key first (for programmatic access from other websites/scripts)
  const apiKey = req.headers["x-api-key"] || req.query.api_key;
  if (apiKey && apiKey === API_KEY) {
    req.user = { email: "api-key-user@system", uid: "api-key-access", role: "admin" };
    req.userRole = "admin";
    return next();
  }

  // 2. Fallback to Firebase ID Token (for the web dashboard)
  let token = req.query.token || null;
  const authHeader = req.headers["authorization"];
  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.split(" ")[1];
  }

  if (!token) return res.status(401).json({ error: "Missing Firebase token or API key" });

  try {
    // Fix #3: Cache token verification results for 5 minutes.
    // verifyIdToken is called on EVERY request — caching avoids repeated Firebase SDK calls.
    const decoded = await getCachedVerifiedToken(token);
    const dbData = readDb(); // Fix #2: single readDb call, reused below
    const userRecord = dbData.users[decoded.email] || Object.values(dbData.users).find(u => u.uid === decoded.uid);

    if (!userRecord) {
      console.warn(`Unauthorized login attempt from: ${decoded.email}`);
      return res.status(403).json({ error: "Email not authorized", email: decoded.email });
    }

    // Token version check (Global Logout)
    if (
      typeof decoded.tokenVersion === "number" &&
      typeof userRecord.tokenVersion === "number" &&
      decoded.tokenVersion < userRecord.tokenVersion
    ) {
      _tokenCache.delete(token);
      return res.status(401).json({ error: "Session expired due to security policy or password change." });
    }

    req.userRole = userRecord.role;
    req.user = decoded;
    req.user.role = userRecord.role;
    req.user.permissions = userRecord.permissions || {};

    // --- 2FA ENFORCEMENT ---
    // Fix #2: Reuse dbData from above instead of calling readDb() again
    if (!dbData.security) dbData.security = {};
    const userSec = dbData.security[decoded.uid];
    if (userSec && userSec.mfaEnabled) {
      // Accept MFA token from cookie (same-domain) OR x-mfa-token header (Vercel proxy fallback)
      const mfaToken = req.cookies.mfa_token || req.headers["x-mfa-token"];
      if (!mfaToken) {
        return res.status(401).json({ error: "MFA required", mfaRequired: true });
      }

      // Verify the JWT MFA token
      try {
        const [uid, timestamp, signature] = mfaToken.split(".");
        if (uid !== decoded.uid) throw new Error("Invalid MFA token UID");
        
        // Very basic signature validation using project ID as secret
        const expectedSig = crypto.createHmac("sha256", process.env.FIREBASE_PROJECT_ID).update(`${uid}.${timestamp}`).digest("hex");
        if (signature !== expectedSig) throw new Error("Invalid MFA token signature");
        
        // Ensure token isn't expired (e.g., 24 hours)
        if (Date.now() - parseInt(timestamp) > 24 * 60 * 60 * 1000) {
          throw new Error("MFA token expired");
        }
      } catch (err) {
        return res.status(401).json({ error: "Invalid or expired MFA token", mfaRequired: true });
      }
    }

    next();
  } catch (err) {
    console.error("requireAuth error:", err);
    return res.status(401).json({ error: "Invalid Firebase token" });
  }
};

const requireSuperAdmin = (req, res, next) => {
  requireAuth(req, res, () => {
    if (req.userRole !== "super_admin") {
      return res.status(403).json({ error: "Super Admin privileges required." });
    }
    next();
  });
};

const requireAdmin = (req, res, next) => {
  requireAuth(req, res, () => {
    console.log("In requireAdmin callback, req.userRole:", req.userRole, "req.user:", req.user);
    if (req.userRole !== "super_admin" && req.userRole !== "admin") {
      return res.status(403).json({ error: "Admin privileges required. Role was: " + req.userRole });
    }
    next();
  });
};

const requirePermission = (action) => {
  return (req, res, next) => {
    // API Keys bypass granular permissions
    if (req.user && (req.user.isApiKey || req.user.uid === "api-key-access" || req.user.uid === "api-key-user")) {
      return next();
    }

    const dbData = readDb();
    const userRecord = req.user ? dbData.users[req.user.email] : null;
    
    // If no user record found, they shouldn't even be here, but fail safe
    if (!userRecord) {
      return res.status(403).json({ error: "Access denied." });
    }
    
    const defaultPermissions = {
      super_admin: { canUpload: true, canDelete: true, canShare: true, canDownload: true },
      admin: { canUpload: true, canDelete: true, canShare: true, canDownload: true },
      home_member: { canUpload: true, canDelete: false, canShare: false, canDownload: true },
      guest: { canUpload: false, canDelete: false, canShare: false, canDownload: true }
    };

    const userPerms = {
      ...(defaultPermissions[req.userRole || userRecord.role] || defaultPermissions.guest),
      ...(userRecord.permissions || {})
    };

    if (!userPerms[action]) {
      return res.status(403).json({ error: `Permission denied: Requires ${action}` });
    }
    next();
  };
};

// =====================
// ALERTS (Login / Visit)
// =====================
app.post("/api/alerts/login", requireAuth, (req, res) => {
  const email = req.user?.email || "Unknown Admin";
  sendSystemAlertEmail("Admin Login", `Admin <strong>${email}</strong> has successfully logged into the dashboard.`, "🔐", "onLogin");
  res.json({ success: true });
});

app.post("/api/alerts/visit", visitLimiter, (req, res) => {
  const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress;
  sendSystemAlertEmail("Website Visit", `Someone visited the website from IP: <strong>${ip}</strong>.`, "👀");
  res.json({ success: true });
});

// =====================
// DIRECTORIES SETUP
// =====================
const THUMBNAIL_PATH = path.join(UPLOAD_PATH, "_thumbnails");
const TRASH_PATH = path.join(UPLOAD_PATH, "_trash");
const BACKUPS_PATH = path.join(UPLOAD_PATH, "_backups");

[UPLOAD_PATH, THUMBNAIL_PATH, TRASH_PATH, BACKUPS_PATH].forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

// On startup: purge any 0-byte backup zips left from previous failed runs
try {
  fs.readdirSync(BACKUPS_PATH)
    .filter(f => f.startsWith("backup-") && f.endsWith(".zip"))
    .forEach(f => {
      const fp = path.join(BACKUPS_PATH, f);
      try {
        if (fs.statSync(fp).size === 0) {
          fs.unlinkSync(fp);
          console.log(`🗑️ Deleted empty backup on startup: ${f}`);
        }
      } catch (e) {}
    });
} catch (e) {}

// =====================
// FFMEG VIDEO COMPRESSION UTILS
// =====================
const compressVideo = (srcPath, destPath) => {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return resolve(false);

    // Convert to webm/mp4 using medium-compression parameters
    const tempOut = destPath + ".tmp.mp4";
    const cmd = `ffmpeg -y -i "${srcPath}" -vcodec libx264 -crf 28 -preset fast -acodec aac -b:a 128k "${tempOut}"`;

    exec(cmd, (err) => {
      if (err) {
        if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut);
        return reject(err);
      }
      // Replace original file with compressed file
      fs.renameSync(tempOut, destPath);
      resolve(true);
    });
  });
};

// =====================
// SHARP IMAGE UTILS
// =====================
async function processImageUpload(srcPath, filename, folder) {
  if (!sharp) return null;

  const ext = path.extname(filename).toLowerCase();
  const baseName = path.basename(filename, ext);
  const webpFilename = `${Date.now()}-${baseName}.webp`;
  const folderPath = folder === "root" ? UPLOAD_PATH : path.join(UPLOAD_PATH, folder);
  const destWebpPath = path.join(folderPath, webpFilename);

  if (!fs.existsSync(folderPath)) {
    fs.mkdirSync(folderPath, { recursive: true });
  }

  try {
    await sharp(srcPath)
      .resize(1920, 1080, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 80 })
      .toFile(destWebpPath);

    const thumbFilename = `${webpFilename}-thumb.webp`;
    await sharp(destWebpPath)
      .resize(300, 300, { fit: "cover" })
      .webp({ quality: 70 })
      .toFile(path.join(THUMBNAIL_PATH, thumbFilename));

    // fs.unlinkSync(srcPath); // Deferred to mlService or timeout

    return {
      name: webpFilename,
      thumbnail: thumbFilename
    };
  } catch (err) {
    console.error("Image processing error:", err);
    return null;
  }
}

// =====================
// FILE CACHE SYSTEM
// =====================
let fileCache = [];
let isCacheLoaded = false;

const fsPromises = fs.promises;

async function getAllFilesAsync(dirPath, db, arrayOfFiles = [], _thumbSet = null) {
  const customBaseUrl = db.settings?.customBaseUrl || "";
  if (!fs.existsSync(dirPath)) return arrayOfFiles;

  // On the first (top-level) call, pre-load ALL existing thumbnail filenames
  // into a Set with a single readdir — avoids one fsPromises.access() per file.
  if (_thumbSet === null) {
    try {
      const thumbNames = await fsPromises.readdir(THUMBNAIL_PATH);
      _thumbSet = new Set(thumbNames);
    } catch (e) {
      _thumbSet = new Set();
    }
  }

  try {
    // withFileTypes returns Dirent objects — isDirectory() is free (no extra stat needed)
    const entries = await fsPromises.readdir(dirPath, { withFileTypes: true });

    const fileEntries = [];

    for (const entry of entries) {
      const file = entry.name;
      if (
        file === "db.json" || file === "notes.json" || file === "pm2-debug.txt" ||
        file.endsWith(".enc") || file.startsWith("_") || file === "node_modules" || file.startsWith(".") ||
        file === "deployments" || file.startsWith("watchdog_") || file.endsWith(".tmp")
      ) continue;

      const fullPath = path.join(dirPath, entry.name);

      if (entry.isDirectory()) {
        // Recurse into subdirectory (still sequential per dir, but parallel within each dir)
        await getAllFilesAsync(fullPath, db, arrayOfFiles, _thumbSet);
      } else {
        fileEntries.push({ file, fullPath });
      }
    }

    // Parallelize stat() calls in batches of 32 instead of one at a time
    const BATCH_SIZE = 32;
    for (let i = 0; i < fileEntries.length; i += BATCH_SIZE) {
      const batch = fileEntries.slice(i, i + BATCH_SIZE);
      await Promise.all(batch.map(async ({ file, fullPath }) => {
        let stat;
        try {
          stat = await fsPromises.stat(fullPath);
        } catch (err) {
          return; // Skip broken symlinks / unreadable files
        }

        const relativePath = path.relative(UPLOAD_PATH, fullPath).replace(/\\/g, "/");
        const folder = path.dirname(relativePath) === "." ? "root" : path.dirname(relativePath);
        const ext = path.extname(file).toLowerCase();

        let type = "unknown";
        if ([".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".ico", ".bmp", ".tiff"].includes(ext)) type = "image";
        else if ([".mp4", ".webm", ".mov", ".avi", ".mkv"].includes(ext)) type = "video";
        else if ([".mp3", ".wav", ".ogg", ".flac", ".aac", ".m4a"].includes(ext)) type = "audio";
        else if ([".pdf"].includes(ext)) type = "pdf";
        else if ([".html", ".htm"].includes(ext)) type = "html";
        else if ([".zip", ".tar", ".gz", ".rar", ".7z", ".tar.gz", ".tar.bz2"].includes(ext)) type = "archive";
        else if ([".apk", ".aab", ".exe", ".msi", ".dmg", ".pkg", ".deb", ".rpm", ".ipa", ".appx", ".appxbundle", ".msix", ".msixbundle", ".wgt", ".tpk", ".ipk", ".appimage", ".crx", ".xpi"].includes(ext)) type = "installer";
        else if ([
          ".txt", ".md", ".css", ".js", ".ts", ".jsx", ".tsx",
          ".py", ".json", ".xml", ".csv", ".yaml", ".yml", ".sh", ".bash",
          ".php", ".rb", ".java", ".c", ".cpp", ".h", ".cs", ".go", ".rs",
          ".sql", ".graphql", ".env", ".toml", ".ini", ".cfg", ".log", ".spec",
          ".m3u", ".m3u8"
        ].includes(ext)) type = "code";
        // Dotfiles with no extension (e.g. .gitignore) — treat as code
        else if (!ext && file.startsWith(".")) type = "code";

        const fileKey = `${folder}/${file}`;
        const meta = db.files[fileKey] || { isPublic: true, downloads: 0 };

        // O(1) Set lookup — no disk I/O per file
        const thumbFilename = `${file}-thumb.webp`;
        const hasThumb = _thumbSet.has(thumbFilename);

        arrayOfFiles.push({
          name: file,
          folder: folder,
          url: customBaseUrl ? `${customBaseUrl}/file-serve/${folder}/${file}` : `/file-serve/${folder}/${file}`,
          thumbnailUrl: hasThumb ? (customBaseUrl ? `${customBaseUrl}/thumbnails/${thumbFilename}` : `/thumbnails/${thumbFilename}`) : null,
          size: stat.size,
          type: type,
          createdAt: stat.birthtime,
          isPublic: meta.isPublic,
          downloads: meta.downloads || 0,
          pinned: !!meta.pinned,
          expiresAt: meta.expiresAt || null,
          hash: meta.hash || null,
          tags: meta.tags || [],
          note: meta.note || "",
          exif: meta.exif || null,
          faceIds: meta.faceIds || [],
          owner: meta.owner || "setupg98@gmail.com"
        });
      }));
    }
  } catch (err) {
    console.error("Error reading directory in async scan:", err);
  }

  return arrayOfFiles;
}

async function rebuildFileCache() {
  try {
    const db = readDb();
    const newCache = await getAllFilesAsync(UPLOAD_PATH, db);
    // Sort by creation date descending by default
    fileCache = newCache.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    isCacheLoaded = true;
    console.log(`⚡ File cache rebuilt asynchronously. Total files cached: ${fileCache.length}`);
  } catch (err) {
    console.error("❌ Error rebuilding file cache:", err);
  }
}

// Initial cache build
rebuildFileCache().catch(console.error);

// Synchronous fallback for internal non-blocking scans (compatibility)
const getAllFiles = (dirPath, db, arrayOfFiles = []) => {
  if (!fs.existsSync(dirPath)) return arrayOfFiles;
  const files = fs.readdirSync(dirPath);
  files.forEach((file) => {
    if (file === "db.json" || file === "notes.json" || file === "pm2-debug.txt" || file.endsWith(".enc") || file.startsWith("_") || file === "node_modules" || file.startsWith(".") || file === "deployments" || file.startsWith("watchdog_") || file.endsWith(".tmp")) return;
    const fullPath = path.join(dirPath, file);
    if (fs.statSync(fullPath).isDirectory()) {
      arrayOfFiles = getAllFiles(fullPath, db, arrayOfFiles);
    } else {
      const relativePath = path.relative(UPLOAD_PATH, fullPath).replace(/\\/g, "/");
      const folder = path.dirname(relativePath) === "." ? "root" : path.dirname(relativePath);
      const ext = path.extname(file).toLowerCase();
      let type = "unknown";
      if ([".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".ico", ".bmp", ".tiff"].includes(ext)) type = "image";
      else if ([".mp4", ".webm", ".mov", ".avi", ".mkv"].includes(ext)) type = "video";
      else if ([".mp3", ".wav", ".ogg", ".flac", ".aac", ".m4a"].includes(ext)) type = "audio";
      else if ([".pdf"].includes(ext)) type = "pdf";
      else if ([".html", ".htm"].includes(ext)) type = "html";
      else if ([".zip", ".tar", ".gz", ".rar", ".7z", ".tar.gz", ".tar.bz2"].includes(ext)) type = "archive";
      else if ([".apk", ".aab", ".exe", ".msi", ".dmg", ".pkg", ".deb", ".rpm", ".ipa", ".appx", ".appxbundle", ".msix", ".msixbundle", ".wgt", ".tpk", ".ipk", ".appimage", ".crx", ".xpi"].includes(ext)) type = "installer";
      else if ([
        ".txt", ".md", ".css", ".js", ".ts", ".jsx", ".tsx",
        ".py", ".json", ".xml", ".csv", ".yaml", ".yml", ".sh", ".bash",
        ".php", ".rb", ".java", ".c", ".cpp", ".h", ".cs", ".go", ".rs",
        ".sql", ".graphql", ".env", ".toml", ".ini", ".cfg", ".log", ".spec",
        ".m3u", ".m3u8"
      ].includes(ext)) type = "code";
      // Dotfiles with no extension (e.g. .gitignore) — treat as code
      else if (!ext && file.startsWith(".")) type = "code";
      const fileKey = `${folder}/${file}`;
      const meta = db.files[fileKey] || { isPublic: true, downloads: 0 };
      const thumbFilename = `${file}-thumb.webp`;
      const hasThumb = fs.existsSync(path.join(THUMBNAIL_PATH, thumbFilename));
      arrayOfFiles.push({
        name: file,
        folder: folder,
        url: `/file-serve/${folder}/${file}`,
        thumbnailUrl: hasThumb ? `/thumbnails/${thumbFilename}` : null,
        size: fs.statSync(fullPath).size,
        type: type,
        createdAt: fs.statSync(fullPath).birthtime,
        isPublic: meta.isPublic,
        downloads: meta.downloads || 0,
        pinned: !!meta.pinned,
        expiresAt: meta.expiresAt || null,
        hash: meta.hash || null,
        tags: meta.tags || [],
        note: meta.note || "",
        exif: meta.exif || null,
        faceIds: meta.faceIds || []
      });
    }
  });
  return arrayOfFiles;
};

// =====================
// MULTER SETUP
// =====================
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const folderName = req.body.folder ? req.body.folder.replace(/[^a-zA-Z0-9.\-_/]/g, "") : "";
    const targetDir = (!folderName || folderName === "root") ? UPLOAD_PATH : path.join(UPLOAD_PATH, folderName);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    cb(null, targetDir);
  },
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_");
    cb(null, `${Date.now()}-${safe}`);
  }
});

const ALLOWED_EXTENSIONS = new Set([
  // Images
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".ico", ".bmp", ".tiff",
  // Video
  ".mp4", ".webm", ".mov", ".avi", ".mkv",
  // Audio
  ".mp3", ".wav", ".ogg", ".flac", ".aac", ".m4a",
  // Documents
  ".pdf", ".txt", ".md", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  // Code & Playlists
  ".html", ".htm", ".css", ".js", ".ts", ".jsx", ".tsx",
  ".py", ".json", ".xml", ".csv", ".yaml", ".yml",
  ".sh", ".bash", ".php", ".rb", ".java", ".c", ".cpp",
  ".h", ".cs", ".go", ".rs", ".sql", ".graphql",
  ".env", ".toml", ".ini", ".cfg", ".log", ".spec",
  ".m3u", ".m3u8",
  // Archives
  ".zip", ".tar", ".gz", ".rar", ".7z", ".tar.gz", ".tar.bz2",
  // Installers / Packages / Smart TV Apps
  ".apk", ".aab", ".exe", ".msi", ".dmg", ".pkg", ".deb", ".rpm", ".ipa", ".appx", ".appxbundle", ".msix", ".msixbundle",
  ".wgt", ".tpk", ".ipk", ".appimage", ".crx", ".xpi"
]);

// Common dotfiles (no extension — the full filename IS the identifier)
const ALLOWED_DOTFILES = new Set([
  ".gitignore", ".gitattributes", ".gitmodules", ".gitkeep",
  ".htaccess", ".htpasswd",
  ".npmignore", ".npmrc",
  ".eslintignore", ".eslintrc",
  ".prettierignore", ".prettierrc",
  ".babelrc", ".browserslistrc",
  ".editorconfig", ".nvmrc", ".node-version",
  ".dockerignore", ".env", ".env.local", ".env.example",
  ".travis.yml", ".gitlab-ci.yml"
]);

const fileFilter = (req, file, cb) => {
  const basename = path.basename(file.originalname).toLowerCase();
  const ext = path.extname(file.originalname).toLowerCase();

  // Handle dotfiles: path.extname('.gitignore') === '' but basename starts with '.'
  if (!ext && basename.startsWith(".")) {
    if (ALLOWED_DOTFILES.has(basename)) {
      return cb(null, true);
    }
    return cb(new Error(`Dotfile "${basename}" is not allowed.`));
  }

  if (ALLOWED_EXTENSIONS.has(ext)) {
    cb(null, true);
  } else {
    cb(new Error(`File type "${ext || basename}" is not allowed.`));
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 10000 * 1024 * 1024 } // 10GB
});

// =====================
// RESCAN FILESYSTEM → db.json  
// =====================
app.post("/admin/rescan-files", requireAuth, async (req, res) => {
  try {
    const db = readDb();
    const IGNORED_DIRS = new Set(["_thumbnails", "_trash", "_backups", "_vault"]);
    let added = 0;
    let foldersAdded = 0;

    const scanDir = (dirPath, relFolder) => {
      if (!fs.existsSync(dirPath)) return;
      const entries = fs.readdirSync(dirPath);
      for (const entry of entries) {
        if (entry === "db.json" || entry.startsWith("_") || entry.startsWith(".")) continue;
        const fullPath = path.join(dirPath, entry);
        const stat = fs.statSync(fullPath);

        if (stat.isDirectory()) {
          const folderKey = relFolder === "root" ? entry : `${relFolder}/${entry}`;
          // Register folder in db.folders
          if (!db.folders[folderKey]) {
            db.folders[folderKey] = { name: entry, createdAt: new Date().toISOString() };
            foldersAdded++;
          }
          // Recurse
          scanDir(fullPath, folderKey);
        } else {
          // Register file in db.files
          const fileKey = `${relFolder}/${entry}`;
          if (!db.files[fileKey]) {
            const ext = path.extname(entry).toLowerCase();
            let type = "unknown";
            if ([".jpg",".jpeg",".png",".gif",".webp",".svg",".ico",".bmp",".tiff"].includes(ext)) type = "image";
            else if ([".mp4",".webm",".mov",".avi",".mkv"].includes(ext)) type = "video";
            else if ([".mp3",".wav",".ogg",".flac",".aac",".m4a"].includes(ext)) type = "audio";
            else if ([".pdf"].includes(ext)) type = "pdf";
            else if ([".html",".htm"].includes(ext)) type = "html";
            else if ([".zip",".tar",".gz",".rar",".7z"].includes(ext)) type = "archive";
            else if ([".apk",".aab",".exe",".msi",".dmg",".pkg",".deb",".rpm",".ipa",".appx",".appxbundle",".msix",".msixbundle",".wgt",".tpk",".ipk",".appimage",".crx",".xpi"].includes(ext)) type = "installer";
            else if ([".txt",".md",".css",".js",".ts",".jsx",".tsx",".py",".json",".xml",".csv",".yaml",".yml",".sh",".bash",".php",".rb",".java",".c",".cpp",".h",".cs",".go",".rs",".sql",".graphql",".env",".toml",".ini",".cfg",".log",".spec",".m3u",".m3u8"].includes(ext)) type = "code";
            else if (!ext && entry.startsWith(".")) type = "code";

            db.files[fileKey] = {
              isPublic: true,
              downloads: 0,
              createdAt: stat.birthtime || new Date().toISOString(),
              size: stat.size,
              type,
              tags: [],
              note: "",
            };
            added++;
          }
        }
      }
    };

    scanDir(UPLOAD_PATH, "root");
    writeDb(db);

    res.json({
      success: true,
      message: `Rescan complete! Added ${added} file(s) and ${foldersAdded} folder(s) to the index.`,
      added,
      foldersAdded,
    });
  } catch (err) {
    console.error("Rescan error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// =====================
// FILE SERVING ROUTE
// =====================
app.get(/^\/file-serve\/(.*)/, async (req, res) => {
  const fullPath = decodeURIComponent(req.params[0]);
  const parts = fullPath.split("/");
  if (parts.length < 1) return res.status(404).json({ error: "Invalid path" });
  const name = parts.pop();
  const folder = parts.join("/");
  const resolvedUploadPath = path.resolve(UPLOAD_PATH);
  const filePath = folder === "root" ? path.join(resolvedUploadPath, name) : path.join(resolvedUploadPath, folder, name);

  if (!filePath.startsWith(resolvedUploadPath)) {
    return res.status(403).json({ error: "Access denied" });
  }

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: "File not found" });
  }

  const db = readDb();
  const fileKey = `${folder}/${name}`;
  const fileMeta = db.files[fileKey] || {};
  const isPrivate = fileMeta.isPublic === false;

  if (isPrivate) {
    const bearer = req.headers["authorization"]?.startsWith("Bearer ")
      ? req.headers["authorization"].split(" ")[1]
      : null;
    const token = req.query.token || req.cookies?.token || bearer;
    if (!token) {
      return res.status(401).json({ error: "Unauthorized: Private file" });
    }
    try {
      jwt.verify(token, process.env.JWT_SECRET || "default_secret");
    } catch {
      return res.status(401).json({ error: "Unauthorized: Invalid token" });
    }
  }

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.removeHeader("X-Frame-Options");

  // Serve file with Range support (required for video/audio streaming)
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;

  // Record download analytics AFTER serving — fire-and-forget, non-blocking.
  // writeDbMeta keeps the in-memory cache in sync without triggering a file rescan.
  setImmediate(() => {
    try {
      const freshDb = readDb();
      const dateStr = new Date().toISOString().split("T")[0];
      freshDb.analytics.totalDownloads = (freshDb.analytics.totalDownloads || 0) + fileSize;
      if (!freshDb.analytics.dailyStats[dateStr]) {
        freshDb.analytics.dailyStats[dateStr] = { uploads: 0, downloads: 0 };
      }
      freshDb.analytics.dailyStats[dateStr].downloads = (freshDb.analytics.dailyStats[dateStr].downloads || 0) + fileSize;
      freshDb.files[fileKey] = {
        ...freshDb.files[fileKey],
        downloads: ((freshDb.files[fileKey]?.downloads) || 0) + 1
      };
      writeDbMeta(freshDb);
    } catch (analyticsErr) {
      console.error("Failed to record download analytics:", analyticsErr);
    }
  });

  const mimeType = (() => {
    const ext = path.extname(filePath).toLowerCase();
    const mimes = {
      '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogg': 'video/ogg', '.ogv': 'video/ogg',
      '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska',
      '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.aac': 'audio/aac',
      '.m4a': 'audio/mp4', '.opus': 'audio/opus',
      '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
      '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp',
      '.pdf': 'application/pdf', '.json': 'application/json', '.xml': 'application/xml',
      '.zip': 'application/zip', '.gz': 'application/gzip',
      '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
      '.txt': 'text/plain', '.md': 'text/plain', '.csv': 'text/csv',
    };
    return mimes[ext] || 'application/octet-stream';
  })();

  const rangeHeader = req.headers.range;

  // Set caching headers — public files can be cached by the browser for 1 day.
  // Private files must not be cached.
  if (!isPrivate) {
    res.setHeader("Cache-Control", "public, max-age=86400, stale-while-revalidate=3600");
  } else {
    res.setHeader("Cache-Control", "private, no-cache");
  }

  if (rangeHeader) {
    const parts = rangeHeader.replace(/bytes=/, "").split("-");
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    const chunkSize = end - start + 1;

    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': mimeType,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': mimeType,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(filePath).pipe(res);
  }
});

// Explicit download attachment endpoint
app.get(/^\/file-download\/(.*)/, async (req, res) => {
  const fullPath = decodeURIComponent(req.params[0]);
  const parts = fullPath.split("/");
  if (parts.length < 1) return res.status(404).json({ error: "Invalid path" });
  const name = parts.pop();
  const folder = parts.join("/");
  const resolvedUploadPath = path.resolve(UPLOAD_PATH);
  const filePath = folder === "root" ? path.join(resolvedUploadPath, name) : path.join(resolvedUploadPath, folder, name);

  if (!filePath.startsWith(resolvedUploadPath) || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: "File not found" });
  }

  const db = readDb();
  const fileKey = `${folder}/${name}`;
  const fileMeta = db.files[fileKey] || {};
  const isPrivate = fileMeta.isPublic === false;

  if (isPrivate) {
    const bearer = req.headers["authorization"]?.startsWith("Bearer ")
      ? req.headers["authorization"].split(" ")[1]
      : null;
    const token = req.query.token || req.cookies?.token || bearer;
    if (!token) {
      return res.status(401).json({ error: "Unauthorized: Private file" });
    }
    try {
      jwt.verify(token, process.env.JWT_SECRET || "default_secret");
    } catch {
      return res.status(401).json({ error: "Unauthorized: Invalid token" });
    }
  }

  // Record download analytics
  try {
    const size = fs.statSync(filePath).size;
    const dateStr = new Date().toISOString().split("T")[0];
    db.analytics.totalDownloads = (db.analytics.totalDownloads || 0) + size;
    if (!db.analytics.dailyStats[dateStr]) {
      db.analytics.dailyStats[dateStr] = { uploads: 0, downloads: 0 };
    }
    db.analytics.dailyStats[dateStr].downloads = (db.analytics.dailyStats[dateStr].downloads || 0) + size;
  } catch (analyticsErr) {
    console.error("Failed to record download analytics:", analyticsErr);
  }

  db.files[fileKey] = {
    ...fileMeta,
    downloads: (fileMeta.downloads || 0) + 1
  };
  writeDb(db);
  logEvent("FILE_DOWNLOADED", { folder, name });
  sendSystemAlertEmail("File Downloaded", `File <strong>${name}</strong> was downloaded from <strong>${folder || "root"}</strong>.`, "⬇️", "onDownload");

  res.download(filePath, name);
});

// Serve thumbnails publicly
app.use("/thumbnails", express.static(THUMBNAIL_PATH));

// ==============================
// 2FA (MFA) API
// ==============================

// Helper to cleanup expired mfa codes
function cleanupMfaCodes() {
  const db = readDb();
  let changed = false;
  const now = Date.now();
  for (const uid in db.mfaCodes) {
    if (db.mfaCodes[uid].expiresAt < now) {
      delete db.mfaCodes[uid];
      changed = true;
    }
  }
  if (changed) writeDb(db);
}

app.post("/api/auth/2fa/generate", requireAuth, async (req, res) => {
  try {
    const secret = speakeasy.generateSecret({
      name: `Storage Admin (${req.user.email})`,
    });

    qrcode.toDataURL(secret.otpauth_url, (err, dataUrl) => {
      if (err) return res.status(500).json({ error: "Error generating QR code" });
      res.json({
        secret: secret.base32,
        qrCode: dataUrl,
      });
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/auth/2fa/send-email", async (req, res) => {
  cleanupMfaCodes();
  try {
    let token = req.headers["authorization"];
    if (token && token.startsWith("Bearer ")) token = token.split(" ")[1];
    if (!token) return res.status(401).json({ error: "Missing Firebase token" });
    
    const decoded = jwt.verify(token, process.env.JWT_SECRET || "default_secret");
    
    if (!transporter) {
      return res.status(500).json({ error: "SMTP is not configured on the server." });
    }

    const code = crypto.randomInt(100000, 999999).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes

    const db = readDb();
    db.mfaCodes[decoded.uid] = { code, expiresAt };
    writeDb(db);

    const mailOptions = {
      from: `"Storage Admin" <${process.env.SMTP_USER}>`,
      to: decoded.email,
      subject: `🔒 Your Security Code: ${code}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 40px 20px; background-color: #0f172a; color: #f8fafc; text-align: center;">
          <div style="max-width: 500px; margin: 0 auto; background-color: #1e293b; padding: 40px; border-radius: 16px; box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5), 0 10px 10px -5px rgba(0, 0, 0, 0.3); border: 1px solid #334155;">
            <div style="background-color: #312e81; height: 64px; width: 64px; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 24px auto;">
              <span style="font-size: 32px;">🔒</span>
            </div>
            <h2 style="color: #818cf8; font-weight: 800; font-size: 26px; margin-bottom: 12px; margin-top: 0; letter-spacing: -0.5px;">Authentication Code</h2>
            <p style="color: #cbd5e1; font-size: 16px; margin-bottom: 32px; line-height: 1.6;">Please use the following 6-digit code to verify your identity and complete your login request.</p>
            
            <div style="font-family: 'Courier New', Courier, monospace; font-size: 42px; font-weight: 700; letter-spacing: 12px; color: #ffffff; background-color: #0f172a; padding: 24px; border-radius: 12px; display: inline-block; margin-bottom: 32px; border: 1px solid #475569; box-shadow: inset 0 2px 4px rgba(0,0,0,0.5);">
              ${code}
            </div>
            
            <div style="border-top: 1px solid #334155; padding-top: 24px;">
              <p style="color: #64748b; font-size: 13px; line-height: 1.5; margin: 0;">This code will expire in <strong>10 minutes</strong>.<br>If you did not request this code, please ignore this email or contact support if you have concerns.</p>
            </div>
          </div>
        </div>
      `,
    };

    await transporter.sendMail(mailOptions);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Failed to send email code" });
  }
});

app.post("/api/auth/2fa/verify-setup", requireAuth, async (req, res) => {
  try {
    const { token, secret, method = "app" } = req.body;
    
    let verified = false;

    if (method === "email") {
      const dbJson = readDb();
      const stored = dbJson.mfaCodes[req.user.uid];
      if (stored && stored.code === token && stored.expiresAt > Date.now()) {
        verified = true;
        delete dbJson.mfaCodes[req.user.uid];
        writeDb(dbJson);
      }
    } else {
      verified = speakeasy.totp.verify({
        secret,
        encoding: "base32",
        token,
        window: 1, // Allow ±30s clock drift
      });
    }

    if (verified) {
      const dbJson = readDb();
      if (!dbJson.security) dbJson.security = {};
      dbJson.security[req.user.uid] = {
        mfaEnabled: true,
        mfaMethod: method,
        mfaSecret: method === "app" ? secret : null,
        updatedAt: new Date().toISOString()
      };
      writeDb(dbJson);
      res.json({ success: true });
    } else {
      res.status(400).json({ error: "Invalid code" });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/auth/2fa/disable", requireAuth, async (req, res) => {
  try {
    const { token } = req.body;
    const dbData = readDb();
      if (!dbData.security) dbData.security = {};
      const userSec = dbData.security[req.user.uid];
      if (!userSec || !userSec.mfaEnabled) {
      return res.status(400).json({ error: "2FA is not enabled" });
    }

    const method = doc.data().mfaMethod || "app";
    let verified = false;

    if (method === "email") {
      // Verify against the stored email code
      const dbJson = readDb();
      const stored = dbJson.mfaCodes[req.user.uid];
      if (stored && stored.code === token && stored.expiresAt > Date.now()) {
        verified = true;
        delete dbJson.mfaCodes[req.user.uid];
        writeDb(dbJson);
      }
    } else {
      // Verify TOTP with ±30s clock drift tolerance
      verified = speakeasy.totp.verify({
        secret: doc.data().mfaSecret,
        encoding: "base32",
        token,
        window: 1,
      });
    }

    if (verified) {
      dbData.security[req.user.uid] = { mfaEnabled: false, mfaSecret: null, updatedAt: new Date().toISOString() };
      writeDb(dbData);
      res.json({ success: true });
    } else {
      res.status(400).json({ error: "Invalid code" });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Note: This endpoint must NOT use requireAuth because the user might not have an MFA cookie yet
app.post("/api/auth/2fa/login", async (req, res) => {
  try {
    const { code } = req.body;
    let token = req.headers["authorization"];
    if (token && token.startsWith("Bearer ")) token = token.split(" ")[1];

    if (!token) return res.status(401).json({ error: "Missing Firebase token" });
    
    const decoded = jwt.verify(token, process.env.JWT_SECRET || "default_secret");
    
    const dbData = readDb();
      if (!dbData.security) dbData.security = {};
      const userSec = dbData.security[decoded.uid];
      if (!userSec || !userSec.mfaEnabled) {
      return res.status(400).json({ error: "2FA is not enabled for this user" });
    }

    const method = doc.data().mfaMethod || "app";
    let verified = false;

    if (method === "email") {
      const dbJson = readDb();
      const stored = dbJson.mfaCodes[decoded.uid];
      if (stored && stored.code === code && stored.expiresAt > Date.now()) {
        verified = true;
        delete dbJson.mfaCodes[decoded.uid];
        writeDb(dbJson);
      }
    } else {
      verified = speakeasy.totp.verify({
        secret: doc.data().mfaSecret,
        encoding: "base32",
        token: code,
        window: 1, // Allow ±30s clock drift between phone and server
      });
    }

    if (verified) {
      const timestamp = Date.now();
      const signature = crypto.createHmac("sha256", process.env.FIREBASE_PROJECT_ID).update(`${decoded.uid}.${timestamp}`).digest("hex");
      const mfaToken = `${decoded.uid}.${timestamp}.${signature}`;

      // Set as httpOnly cookie (works when Express is on same domain)
      res.cookie("mfa_token", mfaToken, {
        httpOnly: true,
        secure: true,
        sameSite: "none",
        maxAge: 24 * 60 * 60 * 1000 // 1 day
      });

      // Also return token in body so client can store in localStorage
      // (needed when Vercel proxy strips Set-Cookie headers)
      res.json({ success: true, mfaToken });
    } else {
      res.status(400).json({ error: "Invalid code" });
    }
  } catch (err) {
    res.status(500).json({ error: "Internal server error" });
  }
});

// Helper endpoint to check if a user has 2FA enabled BEFORE full login
app.get("/api/auth/2fa/status", async (req, res) => {
  try {
    let token = req.query.token || req.headers["authorization"];
    if (token && token.startsWith("Bearer ")) token = token.split(" ")[1];
    
    if (!token) return res.status(401).json({ error: "Missing token" });
    const decoded = jwt.verify(token, process.env.JWT_SECRET || "default_secret");
    
    const dbData = readDb();
      if (!dbData.security) dbData.security = {};
      const userSec = dbData.security[decoded.uid];
      res.json({ 
        mfaEnabled: userSec ? userSec.mfaEnabled : false,
        mfaMethod: userSec ? (userSec.mfaMethod || "app") : null
      });
  } catch (err) {
    res.status(500).json({ error: "Failed to check MFA status" });
  }
});

app.post("/api/auth/logout", (req, res) => {
  res.clearCookie("mfa_token", { sameSite: "none", secure: true });
  res.json({ success: true });
});

// =====================
// CORE ENDPOINTS
// =====================

// 1. GET ALL FILES
app.get("/admin/files", requireAuth, (req, res) => {
  const isAdmin = req.user.role === "super_admin" || req.user.role === "admin";
  if (!isAdmin && req.user.permissions && req.user.permissions.canAccessFiles === false) {
    return res.status(403).json({ error: "Access denied: Files access has been disabled for your account.", blocked: true });
  }
  if (isAdmin) {
    res.json(fileCache);
  } else {
    res.json(fileCache.filter(f => f.owner === req.user.email));
  }
});

// 2. GET STATS WITH FOLDER BREAKDOWNS
app.get("/admin/stats", requireAuth, (req, res) => {
  try {
    const files = (req.user.role === "super_admin" || req.user.role === "admin")
      ? fileCache
      : fileCache.filter(f => f.owner === req.user.email);
    const totalFiles = files.length;
    const totalSize = files.reduce((acc, file) => acc + file.size, 0);

    const folders = new Set();
    const folderStats = {};

    files.forEach(f => {
      folders.add(f.folder);
      if (!folderStats[f.folder]) {
        folderStats[f.folder] = { count: 0, sizeBytes: 0 };
      }
      folderStats[f.folder].count++;
      folderStats[f.folder].sizeBytes += f.size;
    });

    // Also detect empty folders on disk (non-recursive, single directory read, fast!)
    try {
      const items = fs.readdirSync(UPLOAD_PATH);
      items.forEach(item => {
        if (item === "_thumbnails" || item === "_trash" || item === "_vault" || item === "db.json" || item === "deployments" || item === "node_modules" || item.startsWith(".") || item.startsWith("_")) return;
        const fullPath = path.join(UPLOAD_PATH, item);
        try {
          if (fs.statSync(fullPath).isDirectory()) {
            folders.add(item);
            if (!folderStats[item]) {
              folderStats[item] = { count: 0, sizeBytes: 0 };
            }
          }
        } catch (e) { }
      });
    } catch (e) { }

    let mostUploadedFolder = "None";
    let maxFiles = 0;
    Object.entries(folderStats).forEach(([name, data]) => {
      if (data.count > maxFiles && name !== "root") {
        mostUploadedFolder = name;
        maxFiles = data.count;
      }
    });

    let disk = null;
    try {
      const stat = fs.statfsSync(UPLOAD_PATH);
      const total = stat.blocks * stat.bsize;
      const free = stat.bfree * stat.bsize;
      disk = { total, free, used: total - free };
    } catch (e) {
      try {
        const stat = fs.statfsSync(__dirname);
        const total = stat.blocks * stat.bsize;
        const free = stat.bfree * stat.bsize;
        disk = { total, free, used: total - free };
      } catch (e2) {}
    }

    res.json({
      totalFiles,
      totalFolders: folders.size,
      totalSizeMB: (totalSize / (1024 * 1024)).toFixed(2),
      mostUploadedFolder,
      filesByType: files.reduce((acc, file) => {
        acc[file.type] = (acc[file.type] || 0) + 1;
        return acc;
      }, {}),
      foldersBreakdown: folderStats,
      disk
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3b. GENERATE MISSING THUMBNAILS FOR EXISTING FILES
app.post("/admin/generate-thumbnails", requireAuth, async (req, res) => {
  if (!sharp) return res.status(503).json({ error: "Sharp not available on this server" });

  const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tiff"]);
  let generated = 0;
  let skipped = 0;
  let errors = 0;

  async function scanDir(dir) {
    const items = await fsPromises.readdir(dir).catch(() => []);
    for (const item of items) {
      if (item === "_thumbnails" || item === "_trash" || item === "_vault" || item === "db.json" || item === "deployments" || item === "node_modules" || item.startsWith(".") || item.startsWith("_")) continue;
      const fullPath = path.join(dir, item);
      const stat = await fsPromises.stat(fullPath).catch(() => null);
      if (!stat) continue;
      if (stat.isDirectory()) {
        await scanDir(fullPath);
      } else {
        const ext = path.extname(item).toLowerCase();
        if (!IMAGE_EXTS.has(ext)) continue;
        const thumbFilename = `${item}-thumb.webp`;
        const thumbPath = path.join(THUMBNAIL_PATH, thumbFilename);
        const thumbExists = await fsPromises.access(thumbPath).then(() => true).catch(() => false);
        if (thumbExists) { skipped++; continue; }
        try {
          await sharp(fullPath)
            .resize(300, 300, { fit: "cover" })
            .webp({ quality: 70 })
            .toFile(thumbPath);
          generated++;
        } catch (e) {
          console.error("Thumb gen error for", item, e.message);
          errors++;
        }
      }
    }
  }

  try {
    await scanDir(UPLOAD_PATH);
    await rebuildFileCache();
    res.json({ message: "Thumbnail generation complete", generated, skipped, errors });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. UPLOAD FILE WITH DYNAMIC WEB-P & FFMPEG COMPRESSION
const requireUploadAuth = async (req, res, next) => {
  const providedKey = req.query.api_key || req.headers["x-api-key"];
  if (providedKey && providedKey === API_KEY) {
    req.user = { uid: "api-key-user", email: "api-key-user@system", isApiKey: true, role: "admin" };
    req.userRole = "admin";
    return next();
  }
  return requireAuth(req, res, next);
};

app.post("/upload", apiLimiter, requireUploadAuth, requirePermission("canUpload"), (req, res) => {
  upload.single("file")(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: "No file provided" });

    let finalFilename = req.file.filename;
    let folderName = req.body.folder ? req.body.folder.replace(/[^a-zA-Z0-9.\-_/]/g, "") : "root";
    
    // Multi-tenant quota enforcement
    const quotaDb = readDb();
    const user = quotaDb.users[req.user.email] || {};
    const quota = user.storageQuotaBytes;
    if (quota) {
      let used = 0;
      Object.values(quotaDb.files || {}).forEach(f => {
        if (f.owner === req.user.email) used += (f.size || 0);
      });
      if (used + req.file.size > quota) {
         try { fs.unlinkSync(req.file.path); } catch (e) {}
         return res.status(400).json({ error: "Storage Quota Exceeded. Please upgrade or delete files." });
      }
    }

    let isImage = req.file.mimetype.startsWith("image/");
    let isVideo = req.file.mimetype.startsWith("video/");
    let hasThumb = false;

    // Extract EXIF Data before compression strips it
    let exifData = null;
    if (isImage) {
      try {
        const exifr = require("exifr");
        const parsedExif = await exifr.parse(req.file.path, { pick: ['latitude', 'longitude', 'DateTimeOriginal', 'Make', 'Model'] });
        if (parsedExif && (parsedExif.latitude || parsedExif.Make)) {
          exifData = {
            latitude: parsedExif.latitude,
            longitude: parsedExif.longitude,
            dateTimeOriginal: parsedExif.DateTimeOriginal,
            cameraMake: parsedExif.Make,
            cameraModel: parsedExif.Model
          };
          console.log(`📍 Extracted EXIF for ${req.file.filename}`);
        }
      } catch (exifErr) {
        console.error("Failed to parse EXIF:", exifErr.message);
      }
    }

    // Image WebP compression & thumb generation
    if (isImage && sharp) {
      const processed = await processImageUpload(req.file.path, req.file.filename, folderName);
      if (processed) {
        // Remove the original multer-saved file now that WebP is created (avoids duplicate cache entries)
        try { if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path); } catch (e) {}
        finalFilename = processed.name;
        hasThumb = true;
      }
    }

    // Trigger ML Face Recognition in the background
    if (isImage) {
      setTimeout(() => {
        const { detectAndGroupFaces } = require('./mlService');
        detectAndGroupFaces(
          req.file.path, // We need to use original path because WebP buffer isn't easily loaded by canvas
          `${folderName}/${finalFilename}`,
          readDb,
          writeDb
        );
      }, 2000);
    }

    // FFmpeg video compression
    if (isVideo && ffmpegPath) {
      try {
        console.log(`🎬 Compressing video background task started: ${finalFilename}`);
        await compressVideo(req.file.path, req.file.path);
        console.log(`✅ Compression succeeded for ${finalFilename}`);
      } catch (videoErr) {
        console.error("❌ Video compression error:", videoErr);
      }
    }

    const finalPath = folderName === "root"
      ? path.join(UPLOAD_PATH, finalFilename)
      : path.join(UPLOAD_PATH, folderName, finalFilename);

    // Compute file hash (SHA256)
    let fileHash = null;
    try {
      if (fs.existsSync(finalPath)) {
        const fileBuffer = fs.readFileSync(finalPath);
        fileHash = crypto.createHash("sha256").update(fileBuffer).digest("hex");
      }
    } catch (hashErr) {
      console.error("Hash calculation failed:", hashErr);
    }

    const fileSize = fs.existsSync(finalPath) ? fs.statSync(finalPath).size : req.file.size;

    // Record upload analytics
    const db = readDb();
    const dateStr = new Date().toISOString().split("T")[0];
    db.analytics.totalUploads = (db.analytics.totalUploads || 0) + fileSize;
    if (!db.analytics.dailyStats[dateStr]) {
      db.analytics.dailyStats[dateStr] = { uploads: 0, downloads: 0 };
    }
    db.analytics.dailyStats[dateStr].uploads = (db.analytics.dailyStats[dateStr].uploads || 0) + fileSize;

    // Update DB
    const fileKey = `${folderName}/${finalFilename}`;
    const isPrivate = req.body.public !== "true" && req.body.public !== true;
    db.files[fileKey] = {
      isPublic: !isPrivate,
      owner: req.user.email,
      downloads: 0,
      hash: fileHash,
      pinned: false,
      tags: [],
      note: "",
      expiresAt: null,
      exif: exifData,
      faceIds: []
    };
    writeDb(db);

    // Immediately add the new file to fileCache so it shows on the Files page without
    // waiting for the async rebuildFileCache() triggered by writeDb to complete.
    const ext = path.extname(finalFilename).toLowerCase();
    let immediateType = "unknown";
    if ([".jpg",".jpeg",".png",".gif",".webp",".svg",".ico",".bmp",".tiff"].includes(ext)) immediateType = "image";
    else if ([".mp4",".webm",".mov",".avi",".mkv"].includes(ext)) immediateType = "video";
    else if ([".mp3",".wav",".ogg",".flac",".aac",".m4a"].includes(ext)) immediateType = "audio";
    else if ([".pdf"].includes(ext)) immediateType = "pdf";
    else if ([".html",".htm"].includes(ext)) immediateType = "html";
    else if ([".zip",".tar",".gz",".rar",".7z"].includes(ext)) immediateType = "archive";
    else if ([".apk",".aab",".exe",".msi",".dmg",".pkg",".deb",".rpm",".ipa",".appx",".appxbundle",".msix",".msixbundle",".wgt",".tpk",".ipk",".appimage",".crx",".xpi"].includes(ext)) immediateType = "installer";
    else if ([".txt",".md",".css",".js",".ts",".jsx",".tsx",".py",".json",".xml",".csv",".yaml",".yml",".sh",".bash",".php",".rb",".java",".c",".cpp",".h",".cs",".go",".rs",".sql",".graphql",".env",".toml",".ini",".cfg",".log",".spec",".m3u",".m3u8"].includes(ext)) immediateType = "code";
    const customBaseUrl = db.settings?.customBaseUrl || "";
    const immediateEntry = {
      name: finalFilename,
      folder: folderName,
      url: customBaseUrl ? `${customBaseUrl}/file-serve/${folderName}/${finalFilename}` : `/file-serve/${folderName}/${finalFilename}`,
      thumbnailUrl: hasThumb ? (customBaseUrl ? `${customBaseUrl}/thumbnails/${finalFilename}-thumb.webp` : `/thumbnails/${finalFilename}-thumb.webp`) : null,
      size: fileSize,
      type: immediateType,
      createdAt: new Date(),
      isPublic: !isPrivate,
      downloads: 0,
      pinned: false,
      expiresAt: null,
      hash: fileHash,
      tags: [],
      note: "",
      exif: exifData,
      faceIds: [],
      owner: req.user.email
    };
    // Prepend to fileCache so the newest file is first (matches sort order)
    fileCache = [immediateEntry, ...fileCache.filter(f => !(f.folder === folderName && f.name === finalFilename))];

    logEvent("FILE_UPLOAD", { folder: folderName, name: finalFilename, size: fileSize, sha256: fileHash });

    // Send System Alert
    sendSystemAlertEmail(
      "File Uploaded",
      `A new file <strong>${finalFilename}</strong> (${(fileSize / 1024 / 1024).toFixed(2)} MB) was uploaded to the <strong>${folderName}</strong> folder.`,
      "🚀",
      "onUpload"
    );

    // AI Auto-Tagging (Background OCR)
    if (isImage) {
      setTimeout(async () => {
        try {
          const Tesseract = require("tesseract.js");
          console.log(`🧠 Starting AI OCR for ${finalFilename}...`);
          const { data: { text } } = await Tesseract.recognize(finalPath, "eng");
          if (text && text.trim().length > 0) {
            // Extract meaningful alphanumeric words longer than 2 chars
            const words = text.replace(/[^a-zA-Z0-9\s]/g, "").split(/\s+/).filter(w => w.length > 2);
            const uniqueTags = [...new Set(words.map(w => w.toLowerCase()))];
            
            if (uniqueTags.length > 0) {
              const currentDb = readDb();
              const fKey = `${folderName}/${finalFilename}`;
              if (currentDb.files[fKey]) {
                currentDb.files[fKey].tags = [...new Set([...(currentDb.files[fKey].tags || []), ...uniqueTags])];
                writeDb(currentDb);
                console.log(`✅ AI OCR tagged ${finalFilename} with ${uniqueTags.length} keywords.`);
              }
            }
          }
        } catch (ocrErr) {
          console.error("❌ AI OCR failed:", ocrErr.message);
        }
      }, 500); // Small delay to ensure file is completely written and unlocked
    }

    res.json({
      success: true,
      name: finalFilename,
      folder: folderName,
      url: `/file-serve/${folderName}/${finalFilename}`,
      thumbnailUrl: hasThumb ? `/thumbnails/${finalFilename}-thumb.webp` : null,
      sha256: fileHash
    });
  });
});

// =====================
// UPLOAD FROM URL
// =====================
app.post("/admin/upload-from-url", apiLimiter, requireAuth, requirePermission("canUpload"), async (req, res) => {
  const { url: remoteUrl, folder: rawFolder, public: isPublicStr } = req.body;

  if (!remoteUrl || typeof remoteUrl !== "string") {
    return res.status(400).json({ error: "A 'url' field is required." });
  }

  // Basic URL validation
  let parsedUrl;
  try {
    parsedUrl = new URL(remoteUrl);
    if (!["http:", "https:"].includes(parsedUrl.protocol)) throw new Error("Bad protocol");
  } catch {
    return res.status(400).json({ error: "Invalid URL. Only http:// and https:// URLs are supported." });
  }

  const folderName = rawFolder ? rawFolder.replace(/[^a-zA-Z0-9.\-_/]/g, "") : "root";
  const isPrivate = isPublicStr !== "true" && isPublicStr !== true;

  try {
    // Fetch the remote resource with browser-like headers to bypass CDN bot-blocks (e.g. Facebook)
    const fetchResponse = await axios.get(remoteUrl, {
      responseType: "arraybuffer",
      maxContentLength: 500 * 1024 * 1024, // 500 MB max
      timeout: 30000,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": `${parsedUrl.protocol}//${parsedUrl.hostname}/`,
      },
      maxRedirects: 10,
    });

    const contentType = fetchResponse.headers["content-type"] || "application/octet-stream";
    const mimeBase = contentType.split(";")[0].trim();

    // Determine file extension
    const mimeToExt = {
      "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/png": ".png",
      "image/gif": ".gif", "image/webp": ".webp", "image/svg+xml": ".svg",
      "image/bmp": ".bmp", "image/tiff": ".tiff", "image/avif": ".avif",
      "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
      "audio/mpeg": ".mp3", "audio/ogg": ".ogg", "audio/wav": ".wav",
      "application/pdf": ".pdf", "application/zip": ".zip",
      "text/plain": ".txt", "text/html": ".html",
    };

    // Try to get filename from Content-Disposition header
    let filename = null;
    const cd = fetchResponse.headers["content-disposition"];
    if (cd) {
      const match = cd.match(/filename\*?=['"]?(?:UTF-8'')?([^'";\n]+)['"]?/i);
      if (match) filename = decodeURIComponent(match[1].trim());
    }

    // Fall back to URL path
    if (!filename) {
      const urlPath = parsedUrl.pathname;
      const urlBasename = path.basename(urlPath.split("?")[0]);
      if (urlBasename && urlBasename.includes(".")) {
        filename = urlBasename;
      }
    }

    // Last resort: uuid + extension from content-type
    const ext = mimeToExt[mimeBase] || path.extname(filename || "") || ".bin";
    if (!filename || !path.extname(filename)) {
      filename = `url-fetch-${crypto.randomBytes(8).toString("hex")}${ext}`;
    }

    // Sanitise filename
    filename = filename.replace(/[^a-zA-Z0-9._\-]/g, "_");

    // Resolve destination folder directory
    const destDir = folderName === "root" ? UPLOAD_PATH : path.join(UPLOAD_PATH, folderName);
    if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });

    let tempFilePath = path.join(destDir, filename);

    // Avoid overwriting existing files by suffixing with a counter
    if (fs.existsSync(tempFilePath)) {
      const nameBase = path.basename(filename, path.extname(filename));
      const nameExt = path.extname(filename);
      filename = `${nameBase}-${crypto.randomBytes(4).toString("hex")}${nameExt}`;
      tempFilePath = path.join(destDir, filename);
    }

    // Write buffer to disk
    fs.writeFileSync(tempFilePath, Buffer.from(fetchResponse.data));

    const isImage = mimeBase.startsWith("image/");
    const isVideo = mimeBase.startsWith("video/");
    let finalFilename = filename;
    let hasThumb = false;
    let exifData = null;

    // Extract EXIF
    if (isImage) {
      try {
        const exifr = require("exifr");
        const parsedExif = await exifr.parse(tempFilePath, { pick: ["latitude", "longitude", "DateTimeOriginal", "Make", "Model"] });
        if (parsedExif && (parsedExif.latitude || parsedExif.Make)) {
          exifData = {
            latitude: parsedExif.latitude,
            longitude: parsedExif.longitude,
            dateTimeOriginal: parsedExif.DateTimeOriginal,
            cameraMake: parsedExif.Make,
            cameraModel: parsedExif.Model,
          };
        }
      } catch {}
    }

    // Sharp WebP compression + thumbnail
    if (isImage && sharp) {
      const processed = await processImageUpload(tempFilePath, filename, folderName);
      if (processed) {
        try { if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch {}
        finalFilename = processed.name;
        hasThumb = true;
      }
    }

    const finalPath = folderName === "root"
      ? path.join(UPLOAD_PATH, finalFilename)
      : path.join(UPLOAD_PATH, folderName, finalFilename);

    // SHA-256 hash
    let fileHash = null;
    try {
      if (fs.existsSync(finalPath)) {
        fileHash = crypto.createHash("sha256").update(fs.readFileSync(finalPath)).digest("hex");
      }
    } catch {}

    const fileSize = fs.existsSync(finalPath) ? fs.statSync(finalPath).size : 0;

    // Analytics
    const db = readDb();
    const dateStr = new Date().toISOString().split("T")[0];
    db.analytics.totalUploads = (db.analytics.totalUploads || 0) + fileSize;
    if (!db.analytics.dailyStats[dateStr]) db.analytics.dailyStats[dateStr] = { uploads: 0, downloads: 0 };
    db.analytics.dailyStats[dateStr].uploads = (db.analytics.dailyStats[dateStr].uploads || 0) + fileSize;

    // DB record
    const fileKey = `${folderName}/${finalFilename}`;
    db.files[fileKey] = {
      isPublic: !isPrivate,
      owner: req.user.email,
      downloads: 0,
      hash: fileHash,
      pinned: false,
      tags: [],
      note: "",
      expiresAt: null,
      exif: exifData,
      faceIds: [],
      sourceUrl: remoteUrl,
    };
    writeDb(db);

    // Immediate fileCache prepend
    const extFinal = path.extname(finalFilename).toLowerCase();
    let immediateType = "unknown";
    if ([".jpg",".jpeg",".png",".gif",".webp",".svg",".ico",".bmp",".tiff",".avif"].includes(extFinal)) immediateType = "image";
    else if ([".mp4",".webm",".mov",".avi",".mkv"].includes(extFinal)) immediateType = "video";
    else if ([".mp3",".wav",".ogg",".flac",".aac",".m4a"].includes(extFinal)) immediateType = "audio";
    else if ([".pdf"].includes(extFinal)) immediateType = "pdf";
    else if ([".html",".htm"].includes(extFinal)) immediateType = "html";
    else if ([".zip",".tar",".gz",".rar",".7z"].includes(extFinal)) immediateType = "archive";

    const customBaseUrl = db.settings?.customBaseUrl || "";
    const immediateEntry = {
      name: finalFilename,
      folder: folderName,
      url: customBaseUrl ? `${customBaseUrl}/file-serve/${folderName}/${finalFilename}` : `/file-serve/${folderName}/${finalFilename}`,
      thumbnailUrl: hasThumb ? (customBaseUrl ? `${customBaseUrl}/thumbnails/${finalFilename}-thumb.webp` : `/thumbnails/${finalFilename}-thumb.webp`) : null,
      size: fileSize,
      type: immediateType,
      createdAt: new Date(),
      isPublic: !isPrivate,
      downloads: 0,
      pinned: false,
      expiresAt: null,
      hash: fileHash,
      tags: [],
      note: "",
      exif: exifData,
      faceIds: [],
      owner: req.user.email,
    };
    fileCache = [immediateEntry, ...fileCache.filter(f => !(f.folder === folderName && f.name === finalFilename))];

    logEvent("FILE_UPLOAD_FROM_URL", { folder: folderName, name: finalFilename, size: fileSize, sourceUrl: remoteUrl });

    sendSystemAlertEmail(
      "File Saved from URL",
      `A file <strong>${finalFilename}</strong> (${(fileSize / 1024 / 1024).toFixed(2)} MB) was fetched from a remote URL into the <strong>${folderName}</strong> folder.`,
      "🌐",
      "onUpload"
    );

    res.json({
      success: true,
      name: finalFilename,
      folder: folderName,
      url: `/file-serve/${folderName}/${finalFilename}`,
      thumbnailUrl: hasThumb ? `/thumbnails/${finalFilename}-thumb.webp` : null,
      sha256: fileHash,
    });
  } catch (err) {
    console.error("❌ upload-from-url error:", err?.message || err);
    const status = err?.response?.status;
    if (status === 403 || status === 401) {
      return res.status(400).json({ error: "Access denied by the remote server. The URL may be private or require login." });
    }
    if (status === 404) {
      return res.status(400).json({ error: "Remote file not found (404). Check the URL and try again." });
    }
    return res.status(500).json({ error: `Could not fetch the remote URL: ${err?.message || "Unknown error"}` });
  }
});

// =====================
// FACES API
// =====================
app.get("/admin/faces", requireAuth, (req, res) => {
  const db = readDb();
  res.json(db.faces || []);
});

app.post("/admin/faces/rename", requireAuth, (req, res) => {
  const { id, name } = req.body;
  const db = readDb();
  if (!db.faces) return res.json({ success: false });
  const face = db.faces.find(f => f.id === id);
  if (face) {
    face.name = name;
    writeDb(db);
    return res.json({ success: true });
  }
  res.json({ success: false });
});

// Check if ML (face-api.js + canvas) is available on this server
app.get("/admin/faces/ml-status", requireAuth, (req, res) => {
  try {
    require.resolve("face-api.js");
    require.resolve("canvas");
    const modelsPath = path.join(__dirname, "models");
    const modelsExist = fs.existsSync(modelsPath) &&
      fs.existsSync(path.join(modelsPath, "ssd_mobilenetv1_model-weights_manifest.json"));
    res.json({ available: true, modelsReady: modelsExist });
  } catch (e) {
    res.json({ available: false, modelsReady: false, reason: e.message });
  }
});

// Scan ALL existing image files for faces (background job)
let scanAllInProgress = false;
app.post("/admin/faces/scan-all", requireAuth, async (req, res) => {
  if (scanAllInProgress) {
    return res.json({ success: false, message: "Scan already in progress." });
  }

  try {
    require.resolve("face-api.js");
    require.resolve("canvas");
  } catch (e) {
    return res.json({
      success: false,
      message: "face-api.js or canvas is not installed on this server. Run: npm install face-api.js canvas"
    });
  }

  const modelsPath = path.join(__dirname, "models");
  if (!fs.existsSync(modelsPath)) {
    return res.json({
      success: false,
      message: "AI models not downloaded. Run: node download-models.js"
    });
  }

  scanAllInProgress = true;
  res.json({ success: true, message: "Scan started in background. Check back in a few minutes." });

  // Run in background
  (async () => {
    try {
      const { detectAndGroupFaces } = require("./mlService");
      const db = readDb();
      const imageExts = [".jpg", ".jpeg", ".png", ".webp", ".bmp"];
      const allFiles = fileCache.filter(f => {
        const ext = path.extname(f.name).toLowerCase();
        return imageExts.includes(ext);
      });

      console.log(`🤖 [SCAN-ALL] Starting face scan of ${allFiles.length} images...`);

      for (const file of allFiles) {
        const filePath = file.folder === "root"
          ? path.join(UPLOAD_PATH, file.name)
          : path.join(UPLOAD_PATH, file.folder, file.name);

        if (!fs.existsSync(filePath)) continue;

        const fileKey = `${file.folder}/${file.name}`;
        const meta = db.files[fileKey] || {};
        if (meta.faceIds && meta.faceIds.length > 0) continue; // Already scanned

        // Copy to a temp path to avoid mlService deleting the original
        const tempPath = filePath + ".facescan.tmp";
        try {
          fs.copyFileSync(filePath, tempPath);
          await detectAndGroupFaces(tempPath, fileKey, readDb, writeDb);
        } catch (e) {
          console.error(`❌ [SCAN-ALL] Failed for ${fileKey}:`, e.message);
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        }

        // Small delay to avoid overloading the CPU
        await new Promise(r => setTimeout(r, 500));
      }

      console.log(`✅ [SCAN-ALL] Face scan complete!`);
    } catch (err) {
      console.error("❌ [SCAN-ALL] Fatal error:", err);
    } finally {
      scanAllInProgress = false;
    }
  })();
});

// Scan ALL existing image files for EXIF/GPS metadata (background job)
let scanExifInProgress = false;
app.post("/admin/map/scan-exif", requireAuth, async (req, res) => {
  if (scanExifInProgress) {
    return res.json({ success: false, message: "EXIF scan already in progress." });
  }

  let exifr;
  try {
    exifr = require("exifr");
  } catch (e) {
    return res.json({
      success: false,
      message: "exifr package is not installed. Run: npm install exifr"
    });
  }

  scanExifInProgress = true;
  res.json({ success: true, message: "EXIF scan started in background. Check back in a minute." });

  // Run in background
  (async () => {
    try {
      const db = readDb();
      const imageExts = [".jpg", ".jpeg", ".png", ".webp", ".heic"];
      const allFiles = fileCache.filter(f => {
        const ext = path.extname(f.name).toLowerCase();
        return imageExts.includes(ext);
      });

      console.log(`📍 [SCAN-EXIF] Starting EXIF scan of ${allFiles.length} images...`);

      let scannedCount = 0;
      let gpsCount = 0;

      for (const file of allFiles) {
        const filePath = file.folder === "root"
          ? path.join(UPLOAD_PATH, file.name)
          : path.join(UPLOAD_PATH, file.folder, file.name);

        if (!fs.existsSync(filePath)) continue;

        const fileKey = `${file.folder}/${file.name}`;
        if (!db.files[fileKey]) db.files[fileKey] = {};
        
        // Skip if we already successfully extracted GPS in the past
        if (db.files[fileKey].exif && db.files[fileKey].exif.latitude) continue;

        try {
          const parsedExif = await exifr.parse(filePath, { pick: ['latitude', 'longitude', 'DateTimeOriginal', 'Make', 'Model'] });
          if (parsedExif && (parsedExif.latitude || parsedExif.Make)) {
            db.files[fileKey].exif = {
              latitude: parsedExif.latitude,
              longitude: parsedExif.longitude,
              dateTimeOriginal: parsedExif.DateTimeOriginal,
              cameraMake: parsedExif.Make,
              cameraModel: parsedExif.Model
            };
            if (parsedExif.latitude) gpsCount++;
          }
          scannedCount++;
          // Save every 50 images to avoid losing progress
          if (scannedCount % 50 === 0) writeDb(db);
        } catch (e) {
          // File might not have EXIF or is corrupt
        }

        // Tiny delay
        await new Promise(r => setTimeout(r, 10));
      }

      writeDb(db); // Final save
      console.log(`✅ [SCAN-EXIF] EXIF scan complete! Found new GPS data for ${gpsCount} images.`);
    } catch (err) {
      console.error("❌ [SCAN-EXIF] Fatal error:", err);
    } finally {
      scanExifInProgress = false;
    }
  })();
});

// Scan ALL existing image files for OCR Tags (background job)
let scanTagsInProgress = false;
app.post("/admin/search/scan-tags", requireAuth, async (req, res) => {
  if (scanTagsInProgress) {
    return res.json({ success: false, message: "Tag scan already in progress." });
  }

  let Tesseract;
  try {
    Tesseract = require("tesseract.js");
  } catch (e) {
    return res.json({
      success: false,
      message: "tesseract.js is not installed. Run: npm install tesseract.js"
    });
  }

  scanTagsInProgress = true;
  res.json({ success: true, message: "Tag scan started in background. Check back in a few minutes." });

  // Run in background
  (async () => {
    try {
      const db = readDb();
      const imageExts = [".jpg", ".jpeg", ".png", ".webp", ".bmp"];
      const allFiles = fileCache.filter(f => {
        const ext = path.extname(f.name).toLowerCase();
        return imageExts.includes(ext);
      });

      console.log(`🧠 [SCAN-TAGS] Starting OCR scan of ${allFiles.length} images...`);

      let scannedCount = 0;
      let taggedCount = 0;

      for (const file of allFiles) {
        const filePath = file.folder === "root"
          ? path.join(UPLOAD_PATH, file.name)
          : path.join(UPLOAD_PATH, file.folder, file.name);

        if (!fs.existsSync(filePath)) continue;

        const fileKey = `${file.folder}/${file.name}`;
        if (!db.files[fileKey]) db.files[fileKey] = {};
        
        // Skip if it already has tags
        if (db.files[fileKey].tags && db.files[fileKey].tags.length > 0) continue;

        try {
          const { data: { text } } = await Tesseract.recognize(filePath, "eng");
          if (text && text.trim().length > 0) {
            const words = text.replace(/[^a-zA-Z0-9\s]/g, "").split(/\s+/).filter(w => w.length > 2);
            const uniqueTags = [...new Set(words.map(w => w.toLowerCase()))];
            
            if (uniqueTags.length > 0) {
              db.files[fileKey].tags = uniqueTags;
              taggedCount++;
            }
          }
          scannedCount++;
          // Save every 20 images
          if (scannedCount % 20 === 0) writeDb(db);
        } catch (e) {
          // File might be corrupt or Tesseract failed
        }

        // Small delay to prevent locking the thread 100%
        await new Promise(r => setTimeout(r, 100));
      }

      writeDb(db); // Final save
      console.log(`✅ [SCAN-TAGS] OCR scan complete! Found tags for ${taggedCount} images.`);
    } catch (err) {
      console.error("❌ [SCAN-TAGS] Fatal error:", err);
    } finally {
      scanTagsInProgress = false;
    }
  })();
});

// 4. DELETE / SOFT-DELETE FILE
app.delete("/admin/file", requireAuth, requirePermission("canDelete"), (req, res) => {
  const { folder, name, force } = req.body;
  if (!name) return res.status(400).json({ error: "File name required" });

  const targetPath = folder && folder !== "root"
    ? path.join(UPLOAD_PATH, folder, name)
    : path.join(UPLOAD_PATH, name);

  if (!targetPath.startsWith(UPLOAD_PATH)) {
    return res.status(403).json({ error: "Invalid path" });
  }

  if (fs.existsSync(targetPath)) {
    const db = readDb();
    const fileKey = `${folder || "root"}/${name}`;

    if (force) {
      // Hard delete (permanent physical deletion)
      fs.unlinkSync(targetPath);
      const thumbPath = path.join(THUMBNAIL_PATH, `${name}-thumb.webp`);
      if (fs.existsSync(thumbPath)) {
        fs.unlinkSync(thumbPath);
      }
      delete db.files[fileKey];
      writeDb(db);

      logEvent("FILE_HARD_DELETE", { folder, name });
      res.json({ success: true, message: "File permanently deleted" });
    } else {
      // Soft delete (Move to _trash directory)
      const trashedName = `${Date.now()}-${name}`;
      const destPath = path.join(TRASH_PATH, trashedName);

      fs.renameSync(targetPath, destPath);

      // Move thumbnail if it exists
      const thumbPath = path.join(THUMBNAIL_PATH, `${name}-thumb.webp`);
      let hasThumb = false;
      if (fs.existsSync(thumbPath)) {
        const destThumbPath = path.join(TRASH_PATH, `${trashedName}-thumb.webp`);
        fs.renameSync(thumbPath, destThumbPath);
        hasThumb = true;
      }

      db.trash[trashedName] = {
        originalPath: targetPath,
        originalFolder: folder || "root",
        originalName: name,
        trashedAt: new Date().toISOString(),
        size: fs.statSync(destPath).size,
        hasThumb
      };

      delete db.files[fileKey];
      writeDb(db);

      logEvent("FILE_SOFT_DELETE", { folder, name, trashedAs: trashedName });
      res.json({ success: true, message: "File moved to Trash", trashedName });
    }
  } else {
    res.status(404).json({ error: "File not found" });
  }
});

// 5. CREATE FOLDER
app.post("/create-folder", requireAuth, (req, res) => {
  const { folder } = req.body;
  if (!folder) return res.status(400).json({ error: "Folder name required" });

  const safeFolder = folder.replace(/[^a-zA-Z0-9.\-_/]/g, "");
  const targetDir = path.join(UPLOAD_PATH, safeFolder);

  if (!targetDir.startsWith(UPLOAD_PATH)) {
    return res.status(403).json({ error: "Invalid path" });
  }

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
    logEvent("FOLDER_CREATE", { folder: safeFolder });
    res.json({ success: true, message: "Folder created" });
  } else {
    res.status(400).json({ error: "Folder already exists" });
  }
});

// 6. RENAME FILE/FOLDER
app.post("/rename", requireAuth, (req, res) => {
  const { oldPath, newPath } = req.body;
  if (!oldPath || !newPath) return res.status(400).json({ error: "oldPath and newPath required" });

  const resolvedUploadPath = path.resolve(UPLOAD_PATH);
  const absoluteOld = path.resolve(path.join(UPLOAD_PATH, oldPath));
  const absoluteNew = path.resolve(path.join(UPLOAD_PATH, newPath));

  if (!absoluteOld.startsWith(resolvedUploadPath) || !absoluteNew.startsWith(resolvedUploadPath)) {
    return res.status(403).json({ error: "Invalid path" });
  }

  if (!fs.existsSync(absoluteOld)) {
    return res.status(404).json({ error: "Source not found" });
  }

  try {
    fs.renameSync(absoluteOld, absoluteNew);

    const db = readDb();
    const oldKey = oldPath.includes("/") ? oldPath : `root/${oldPath}`;
    const newKey = newPath.includes("/") ? newPath : `root/${newPath}`;

    if (db.files[oldKey]) {
      db.files[newKey] = db.files[oldKey];
      delete db.files[oldKey];
      writeDb(db);
    } else {
      writeDb(db); // Rebuild cache even if no meta entry
    }

    // Also rename thumbnail if it exists
    const oldFileName = path.basename(oldPath);
    const newFileName = path.basename(newPath);
    const oldThumb = path.join(THUMBNAIL_PATH, `${oldFileName}-thumb.webp`);
    const newThumb = path.join(THUMBNAIL_PATH, `${newFileName}-thumb.webp`);
    if (fs.existsSync(oldThumb)) {
      try { fs.renameSync(oldThumb, newThumb); } catch (e) { /* non-fatal */ }
    }

    logEvent("FILE_RENAME", { oldPath, newPath });
    res.json({ success: true, message: "Renamed successfully" });
  } catch (err) {
    console.error("Rename error:", err);
    res.status(500).json({ error: "Failed to rename file: " + err.message });
  }
});

// 7. MOVE FILE
app.post("/move-file", requireAuth, (req, res) => {
  const { file, sourceFolder, destinationFolder } = req.body;
  if (!file || destinationFolder === undefined) return res.status(400).json({ error: "Missing parameters" });

  const srcPath = sourceFolder && sourceFolder !== "root"
    ? path.join(UPLOAD_PATH, sourceFolder, file)
    : path.join(UPLOAD_PATH, file);

  const destPath = destinationFolder && destinationFolder !== "root"
    ? path.join(UPLOAD_PATH, destinationFolder, file)
    : path.join(UPLOAD_PATH, file);

  if (!srcPath.startsWith(UPLOAD_PATH) || !destPath.startsWith(UPLOAD_PATH)) {
    return res.status(403).json({ error: "Invalid path" });
  }

  if (!fs.existsSync(path.dirname(destPath))) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
  }

  if (fs.existsSync(srcPath)) {
    fs.renameSync(srcPath, destPath);

    const db = readDb();
    const oldKey = `${sourceFolder || "root"}/${file}`;
    const newKey = `${destinationFolder || "root"}/${file}`;
    if (db.files[oldKey]) {
      db.files[newKey] = db.files[oldKey];
      delete db.files[oldKey];
      writeDb(db);
    }

    logEvent("FILE_MOVE", { file, sourceFolder, destinationFolder });
    res.json({ success: true, message: "File moved successfully" });
  } else {
    res.status(404).json({ error: "Source file not found" });
  }
});

// 7.5 MOVE FOLDER
app.post("/admin/move-folder", requireAuth, (req, res) => {
  const { sourceFolder, destinationFolder } = req.body;
  if (!sourceFolder || destinationFolder === undefined) return res.status(400).json({ error: "Missing parameters" });
  if (sourceFolder === destinationFolder || sourceFolder === "root") return res.status(400).json({ error: "Invalid move" });

  const srcPath = path.join(UPLOAD_PATH, sourceFolder);
  const destName = path.basename(sourceFolder);
  const destPath = destinationFolder === "root" || !destinationFolder
    ? path.join(UPLOAD_PATH, destName)
    : path.join(UPLOAD_PATH, destinationFolder, destName);

  if (!srcPath.startsWith(UPLOAD_PATH) || !destPath.startsWith(UPLOAD_PATH)) {
    return res.status(403).json({ error: "Invalid path" });
  }

  if (fs.existsSync(destPath)) {
    return res.status(400).json({ error: "Destination folder already exists" });
  }

  if (fs.existsSync(srcPath)) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.renameSync(srcPath, destPath);

    const db = readDb();
    const oldPrefix = `${sourceFolder}/`;
    const newPrefix = destinationFolder === "root" || !destinationFolder ? `${destName}/` : `${destinationFolder}/${destName}/`;

    const newFiles = {};
    for (const key in db.files) {
      if (key.startsWith(oldPrefix)) {
        const rest = key.substring(oldPrefix.length);
        newFiles[`${newPrefix}${rest}`] = {
          ...db.files[key],
          folder: destinationFolder === "root" || !destinationFolder ? destName : `${destinationFolder}/${destName}`
        };
      } else {
        newFiles[key] = db.files[key];
      }
    }
    db.files = newFiles;
    writeDb(db);

    logEvent("FOLDER_MOVE", { sourceFolder, destinationFolder });
    res.json({ success: true, message: "Folder moved successfully" });
  } else {
    res.status(404).json({ error: "Source folder not found" });
  }
});

// 8. PRIVACY TOGGLE
app.post("/admin/toggle-privacy", requireAuth, (req, res) => {
  const { folder, name, isPublic } = req.body;
  if (!name || isPublic === undefined) return res.status(400).json({ error: "Missing parameter" });

  const db = readDb();
  const fileKey = `${folder || "root"}/${name}`;
  db.files[fileKey] = {
    ...(db.files[fileKey] || { downloads: 0 }),
    isPublic: !!isPublic
  };
  writeDb(db);

  logEvent("PRIVACY_TOGGLE", { folder, name, isPublic });
  res.json({ success: true, message: `Privacy updated to ${isPublic ? "Public" : "Private"}` });
});

// 8b. TOGGLE PIN
app.post("/admin/toggle-pin", requireAuth, (req, res) => {
  const { folder, name } = req.body;
  if (!name) return res.status(400).json({ error: "Missing file name" });

  const db = readDb();
  const fileKey = `${folder || "root"}/${name}`;
  const current = db.files[fileKey] || {};
  db.files[fileKey] = { ...current, pinned: !current.pinned };
  writeDb(db);

  logEvent("TOGGLE_PIN", { folder, name, pinned: db.files[fileKey].pinned });
  res.json({ success: true, pinned: db.files[fileKey].pinned });
});

// 8c. SET EXPIRY
app.post("/admin/set-expiry", requireAuth, (req, res) => {
  const { folder, name, expiresAt } = req.body;
  if (!name) return res.status(400).json({ error: "Missing file name" });

  const db = readDb();
  const fileKey = `${folder || "root"}/${name}`;
  const current = db.files[fileKey] || {};
  
  if (expiresAt) {
    db.files[fileKey] = { ...current, expiresAt };
  } else {
    const { expiresAt: _, ...rest } = current;
    db.files[fileKey] = rest;
  }
  
  writeDb(db);
  logEvent("SET_EXPIRY", { folder, name, expiresAt });
  res.json({ success: true, expiresAt: db.files[fileKey]?.expiresAt || null });
});


// 9. CREATE EXPIRING SHARE
app.post("/admin/create-share", requireAuth, requirePermission("canShare"), (req, res) => {
  const { folder, name, durationMs, password } = req.body;
  if (!name) return res.status(400).json({ error: "File name required" });

  const shareId = crypto.randomBytes(8).toString("hex");
  const expiresAt = durationMs ? Date.now() + durationMs : null;

  const db = readDb();
  db.shares[shareId] = {
    folder: folder || "root",
    name,
    expiresAt,
    password: password ? crypto.createHash("sha256").update(password).digest("hex") : null
  };
  writeDb(db);

  logEvent("SHARE_LINK_CREATE", { folder, name, shareId });
  sendSystemAlertEmail("Share Link Created", `A share link was created for <strong>${name}</strong>.`, "🔗", "onShare");
  res.json({ success: true, shareUrl: `${BASE_URL}/share/${shareId}` });
});

// 9b. SEND SHARE VIA EMAIL
app.post("/admin/share/email", requireAuth, async (req, res) => {
  const { folder, name, email, url, attachFile } = req.body;
  if (!name || !email || !url) {
    return res.status(400).json({ error: "Missing required fields" });
  }

  if (!transporter) {
    return res.status(500).json({ error: "SMTP is not configured on the server." });
  }

  try {
    const absoluteUrl = url.startsWith("http") ? url : `${BASE_URL}${url.startsWith("/") ? "" : "/"}${url}`;
    const displayFilename = name.length > 50 ? name.substring(0, 47) + "..." : name;

    const mailOptions = {
      from: `"Storage Admin" <${process.env.SMTP_USER}>`,
      to: email,
      subject: `📁 A file has been shared with you: ${displayFilename}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 40px 20px; background-color: #f8fafc; color: #334155; text-align: center;">
          <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; padding: 40px; border-radius: 16px; box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.1), 0 4px 6px -2px rgba(0, 0, 0, 0.05); border: 1px solid #e2e8f0;">
            <div style="background-color: #dbeafe; height: 72px; width: 72px; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 24px auto;">
              <span style="font-size: 36px;">📁</span>
            </div>
            <h2 style="color: #3b82f6; font-weight: 800; font-size: 26px; margin-bottom: 12px; margin-top: 0;">File Shared With You</h2>
            <p style="color: #64748b; font-size: 16px; margin-bottom: 32px; line-height: 1.6;">Someone has securely shared a file with you via Storage Admin.</p>
            
            <div style="background-color: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 12px; padding: 20px 24px; margin-bottom: 36px; display: inline-block; max-width: 100%; box-sizing: border-box;">
              <p style="margin: 0; font-size: 18px; font-weight: 600; color: #0f172a; word-break: break-word; overflow-wrap: break-word; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; text-overflow: ellipsis;">${name}</p>
            </div>
            
            <div>
              <a href="${absoluteUrl}" style="display: inline-block; background-color: #3b82f6; color: #ffffff; font-weight: 600; font-size: 16px; text-decoration: none; padding: 16px 32px; border-radius: 8px; transition: background-color 0.2s; box-shadow: 0 4px 6px -1px rgba(59, 130, 246, 0.3);">
                View / Download File
              </a>
            </div>
            
            <div style="margin-top: 40px; padding-top: 24px; border-top: 1px solid #e2e8f0;">
              <p style="color: #94a3b8; font-size: 13px; line-height: 1.5; margin: 0;">If the button doesn't work, copy and paste this link into your browser:<br/><a href="${absoluteUrl}" style="color: #3b82f6; text-decoration: none; word-break: break-all; margin-top: 8px; display: inline-block;">${absoluteUrl}</a></p>
            </div>
          </div>
        </div>
      `,
    };

    if (attachFile) {
      const filePath = folder === "root"
        ? path.join(UPLOAD_PATH, name)
        : path.join(UPLOAD_PATH, folder, name);
      
      if (fs.existsSync(filePath)) {
        const stat = fs.statSync(filePath);
        // Limit to 25MB (26214400 bytes) since SMTP servers commonly reject larger attachments
        if (stat.size <= 26214400) {
          mailOptions.attachments = [{
            filename: name,
            path: filePath
          }];
        }
      }
    }

    await transporter.sendMail(mailOptions);
    logEvent("SHARE_EMAIL_SENT", { folder, name, email });
    res.json({ success: true });
  } catch (err) {
    console.error("Failed to send share email:", err);
    res.status(500).json({ error: "Failed to send email" });
  }
});

// 9c. SEND BULK SHARE VIA EMAIL
app.post("/admin/bulk-share-email", requireAuth, async (req, res) => {
  const { files, email, durationMs, password } = req.body; // files: [{ folder, name }]
  
  if (!Array.isArray(files) || files.length === 0 || !email) {
    return res.status(400).json({ error: "Missing required fields" });
  }

  if (!transporter) {
    return res.status(500).json({ error: "SMTP is not configured on the server." });
  }

  const db = readDb();
  const fileLinks = [];

  // Generate a share link for each file
  files.forEach(({ folder, name }) => {
    const shareId = crypto.randomUUID();
    db.shares[shareId] = {
      folder,
      name,
      expiresAt: durationMs ? Date.now() + durationMs : null,
      password: password ? crypto.createHash("sha256").update(password).digest("hex") : null,
      createdAt: Date.now()
    };
    
    fileLinks.push({
      name,
      url: `${BASE_URL}/share/${shareId}`
    });
    
    logEvent("SHARE_CREATED", { folder, name, shareId });
  });

  writeDb(db);

  try {
    const fileListHtml = fileLinks.map(f => `
      <div style="background-color: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 12px; padding: 16px 20px; margin-bottom: 16px; display: flex; align-items: center; justify-content: space-between;">
        <p style="margin: 0; font-size: 16px; font-weight: 600; color: #0f172a; flex: 1; word-break: break-word; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${f.name}</p>
        <a href="${f.url}" style="display: inline-block; background-color: #3b82f6; color: #ffffff; font-weight: 600; font-size: 14px; text-decoration: none; padding: 10px 20px; border-radius: 8px; margin-left: 16px; white-space: nowrap; transition: background-color 0.2s;">View / Download</a>
      </div>
    `).join("");

    const mailOptions = {
      from: `"Storage Admin" <${process.env.SMTP_USER}>`,
      to: email,
      subject: `📁 ${files.length} file${files.length > 1 ? 's have' : ' has'} been shared with you`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 40px 20px; background-color: #f8fafc; color: #334155; text-align: center;">
          <div style="max-width: 650px; margin: 0 auto; background-color: #ffffff; padding: 40px; border-radius: 16px; box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.1), 0 4px 6px -2px rgba(0, 0, 0, 0.05); border: 1px solid #e2e8f0; text-align: left;">
            <div style="background-color: #dbeafe; height: 72px; width: 72px; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 24px auto;">
              <span style="font-size: 36px;">📁</span>
            </div>
            <h2 style="color: #3b82f6; font-weight: 800; font-size: 26px; margin-bottom: 12px; margin-top: 0; text-align: center;">Files Shared With You</h2>
            <p style="color: #64748b; font-size: 16px; margin-bottom: 32px; line-height: 1.6; text-align: center;">Someone has securely shared ${files.length} file${files.length > 1 ? 's' : ''} with you via Storage Admin.</p>
            
            ${fileListHtml}
            
            <div style="margin-top: 40px; padding-top: 24px; border-top: 1px solid #e2e8f0; text-align: center;">
              <p style="color: #94a3b8; font-size: 13px; line-height: 1.5; margin: 0;">These links ${durationMs ? 'will expire' : 'are permanent'}. Do not share them with anyone else.</p>
            </div>
          </div>
        </div>
      `,
    };

    await transporter.sendMail(mailOptions);
    logEvent("BULK_SHARE_EMAIL_SENT", { count: files.length, email });
    res.json({ success: true, count: files.length });
  } catch (err) {
    console.error("Failed to send bulk share email:", err);
    res.status(500).json({ error: "Failed to send email" });
  }
});

// 10. GET AUDIT LOGS
app.get("/admin/logs", requireAuth, (req, res) => {
  const db = readDb();
  res.json(db.logs);
});

// =====================
// DEVELOPER & API ENDPOINTS
// =====================
app.get("/admin/developer", requireAuth, (req, res) => {
  res.json({ apiKey: API_KEY, baseUrl: BASE_URL });
});

// =====================
// FUTURE-READY USER MANAGEMENT ENDPOINTS
// =====================
app.get("/admin/users", requireAuth, (req, res) => {
  const db = readDb();
  const safeUsers = Object.entries(db.users).map(([username, info]) => ({
    username,
    apiKey: info.apiKey.substring(0, 4) + "..." // Obfuscate keys
  }));
  res.json(safeUsers);
});

app.post("/admin/users", requireAuth, (req, res) => {
  const { username } = req.body;
  if (!username) return res.status(400).json({ error: "Username required" });

  const db = readDb();
  const newApiKey = "key_" + crypto.randomBytes(16).toString("hex");

  db.users[username] = {
    apiKey: newApiKey,
    createdAt: new Date().toISOString()
  };
  writeDb(db);

  logEvent("USER_CREATED", { username });
  res.json({ success: true, username, apiKey: newApiKey });
});

app.delete("/admin/users/:username", requireAuth, (req, res) => {
  const { username } = req.params;
  const db = readDb();

  if (db.users[username]) {
    delete db.users[username];
    writeDb(db);
    logEvent("USER_DELETED", { username });
    res.json({ success: true, message: `User ${username} deleted.` });
  } else {
    res.status(404).json({ error: "User not found" });
  }
});

// =====================
// PUBLIC SHARE RESOLUTION ENDPOINT
// =====================
app.get("/share/:shareId", (req, res) => {
  const { shareId } = req.params;
  const db = readDb();
  const share = db.shares[shareId];

  const renderSharePage = (title, message, isPasswordForm = false, isError = false) => `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${title}</title>
      <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
      <style>
        :root {
          --bg-color: #0f172a;
          --card-bg: rgba(30, 41, 59, 0.7);
          --card-border: rgba(255, 255, 255, 0.1);
          --primary: #6366f1;
          --primary-hover: #4f46e5;
          --text-main: #f8fafc;
          --text-muted: #94a3b8;
        }
        body {
          font-family: 'Inter', -apple-system, sans-serif;
          background: var(--bg-color);
          background-image: radial-gradient(circle at top right, rgba(99, 102, 241, 0.15), transparent 40%), radial-gradient(circle at bottom left, rgba(236, 72, 153, 0.1), transparent 40%);
          color: var(--text-main);
          display: flex; align-items: center; justify-content: center;
          min-height: 100vh; margin: 0;
        }
        .container {
          width: 100%; max-width: 400px; padding: 20px;
          animation: fadeIn 0.4s ease-out forwards;
        }
        @keyframes fadeIn {
          from { opacity: 0; transform: translateY(10px); }
          to { opacity: 1; transform: translateY(0); }
        }
        .card {
          background: var(--card-bg);
          backdrop-filter: blur(16px);
          -webkit-backdrop-filter: blur(16px);
          border: 1px solid var(--card-border);
          border-radius: 24px; padding: 40px; text-align: center;
          box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);
          position: relative; overflow: hidden;
        }
        .card::before {
          content: ''; position: absolute; top: 0; left: 0; right: 0; height: 4px;
          background: linear-gradient(90deg, #6366f1, #ec4899);
        }
        .icon-wrapper {
          width: 64px; height: 64px; border-radius: 50%;
          display: flex; align-items: center; justify-content: center; margin: 0 auto 24px;
          background: ${isError ? 'rgba(239, 68, 68, 0.1)' : 'rgba(99, 102, 241, 0.1)'};
          border: 1px solid ${isError ? 'rgba(239, 68, 68, 0.2)' : 'rgba(99, 102, 241, 0.2)'};
          color: ${isError ? '#ef4444' : '#818cf8'};
        }
        .icon-wrapper svg { width: 32px; height: 32px; }
        h3 { font-size: 24px; font-weight: 700; margin: 0 0 12px; letter-spacing: -0.025em; }
        p { color: var(--text-muted); font-size: 15px; line-height: 1.5; margin: 0 0 32px; }
        form { display: flex; flex-direction: column; gap: 16px; }
        input {
          width: 100%; background: rgba(15, 23, 42, 0.6); border: 1px solid ${isError ? 'rgba(239, 68, 68, 0.4)' : 'rgba(255, 255, 255, 0.1)'};
          color: white; padding: 14px 16px; border-radius: 12px; font-size: 15px; font-family: inherit; box-sizing: border-box; transition: all 0.2s;
        }
        input:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.2); }
        button {
          background: var(--primary); color: white; border: none; padding: 14px 24px; border-radius: 12px;
          font-size: 15px; font-weight: 600; font-family: inherit; cursor: pointer; transition: all 0.2s;
          box-shadow: 0 4px 6px -1px rgba(99, 102, 241, 0.4);
        }
        button:hover { background: var(--primary-hover); transform: translateY(-1px); box-shadow: 0 6px 8px -1px rgba(99, 102, 241, 0.5); }
        .error-text { color: #ef4444; font-size: 13px; margin-top: -8px; margin-bottom: 0px; font-weight: 500; text-align: left; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="card">
          <div class="icon-wrapper">
            ${isError && !isPasswordForm 
              ? `<svg fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/></svg>`
              : `<svg fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"/></svg>`}
          </div>
          <h3>${title}</h3>
          <p>${message}</p>
          ${isPasswordForm ? `
            <form method="GET">
              <input type="password" name="pass" placeholder="Enter password" required autofocus />
              ${isError ? `<div class="error-text">Incorrect password. Please try again.</div>` : ''}
              <button type="submit">Unlock File</button>
            </form>
          ` : ''}
        </div>
      </div>
    </body>
    </html>
  `;

  if (!share) {
    return res.status(404).send(renderSharePage("Link Unavailable", "This share link is invalid or no longer exists.", false, true));
  }

  if (share.expiresAt && Date.now() > share.expiresAt) {
    delete db.shares[shareId];
    writeDb(db);
    return res.status(410).send(renderSharePage("Link Expired", "This share link has expired and is no longer accessible.", false, true));
  }

  if (share.password) {
    const providedPass = req.query.pass || req.headers["x-share-password"];
    if (!providedPass) {
      return res.status(401).send(renderSharePage("Protected Link", "This file is protected. Please enter the password to securely access its contents.", true, false));
    }

    const hashedProvided = crypto.createHash("sha256").update(providedPass).digest("hex");
    if (hashedProvided !== share.password) {
      return res.status(403).send(renderSharePage("Protected Link", "This file is protected. Please enter the password to securely access its contents.", true, true));
    }
  }

  const filePath = share.folder === "root"
    ? path.join(UPLOAD_PATH, share.name)
    : path.join(UPLOAD_PATH, share.folder, share.name);

  if (!fs.existsSync(filePath)) {
    return res.status(404).send("File no longer exists.");
  }

  logEvent("SHARE_LINK_USE", { shareId, file: share.name });
  res.sendFile(filePath, { acceptRanges: true });
});

// =====================
// EXPIRED SHARES CLEANUP TASK (Cron Simulation)
// =====================
setInterval(() => {
  const db = readDb();
  let changed = false;
  const now = Date.now();
  Object.entries(db.shares).forEach(([shareId, share]) => {
    if (share.expiresAt && now > share.expiresAt) {
      delete db.shares[shareId];
      changed = true;
    }
  });
  if (changed) {
    writeDb(db);
    console.log("🧹 Auto-cleanup: Removed expired public share links.");
  }
}, 60 * 60 * 1000); // Check once per hour

// =====================
// EMAIL & SHARE ENDPOINTS
// =====================

app.post("/admin/share/email", requireAuth, async (req, res) => {
  const { folder, name, email, url, attachFile } = req.body;
  
  if (!folder || !name || !email || !url) {
    return res.status(400).json({ error: "Missing required fields: folder, name, email, url" });
  }

  if (!transporter) {
    return res.status(503).json({ error: "Email server (SMTP) is not configured or disabled." });
  }

  const filePath = folder === "root" 
    ? path.join(UPLOAD_PATH, name) 
    : path.join(UPLOAD_PATH, folder, name);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: "File not found on server." });
  }

  try {
    const mailOptions = {
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: email,
      subject: `Someone shared a file with you: ${name}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 40px 20px; background-color: #f1f5f9; color: #334155; text-align: center;">
          <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; padding: 30px; border-radius: 16px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
            <div style="background-color: #e0e7ff; height: 60px; width: 60px; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 20px auto;">
              <span style="font-size: 30px;">📁</span>
            </div>
            <h2 style="color: #4f46e5; font-weight: 800; font-size: 24px; margin-bottom: 10px; margin-top: 0;">A File Was Shared With You</h2>
            <p style="color: #64748b; font-size: 16px; margin-bottom: 30px; line-height: 1.5;">You've been granted access to download the following file:</p>
            
            <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; text-align: left; margin-bottom: 30px;">
              <p style="margin: 0; font-weight: 600; color: #0f172a; font-size: 16px;">${name}</p>
            </div>
            
            <a href="${url}" style="display: inline-block; background-color: #4f46e5; color: #ffffff; font-weight: 600; font-size: 16px; text-decoration: none; padding: 14px 28px; border-radius: 8px; transition: background-color 0.2s;">View & Download File</a>
          </div>
        </div>
      `
    };

    if (attachFile) {
      const stats = fs.statSync(filePath);
      const sizeMB = stats.size / (1024 * 1024);
      if (sizeMB <= 25) {
        mailOptions.attachments = [{ filename: name, path: filePath }];
      }
    }

    await transporter.sendMail(mailOptions);
    res.json({ success: true });
  } catch (err) {
    console.error("Email send error:", err);
    res.status(500).json({ error: "Failed to send email." });
  }
});

app.post("/admin/bulk-share-email", requireAuth, async (req, res) => {
  const { files, email, durationMs, password } = req.body;
  
  if (!Array.isArray(files) || files.length === 0 || !email) {
    return res.status(400).json({ error: "Missing required fields: files array and email" });
  }

  if (!transporter) {
    return res.status(503).json({ error: "Email server (SMTP) is not configured." });
  }

  const db = readDb();
  const fileLinks = [];
  
  let hashedPassword = null;
  if (password) {
    hashedPassword = crypto.createHash("sha256").update(password).digest("hex");
  }

  for (const f of files) {
    const filePath = f.folder === "root" 
      ? path.join(UPLOAD_PATH, f.name) 
      : path.join(UPLOAD_PATH, f.folder, f.name);

    if (fs.existsSync(filePath)) {
      const shareId = crypto.randomBytes(16).toString("hex");
      const expiresAt = durationMs ? Date.now() + durationMs : null;

      db.shares[shareId] = {
        folder: f.folder,
        name: f.name,
        createdAt: Date.now(),
        expiresAt,
        password: hashedPassword,
      };

      fileLinks.push({
        name: f.name,
        url: `${BASE_URL}/share/${shareId}`
      });
    }
  }

  if (fileLinks.length === 0) {
    return res.status(404).json({ error: "None of the specified files were found." });
  }

  writeDb(db);

  try {
    const listHtml = fileLinks.map(f => 
      `<li style="margin-bottom: 12px; padding-bottom: 12px; border-bottom: 1px solid #e2e8f0; list-style-type: none;">
        <p style="margin: 0 0 6px 0; font-weight: 600; color: #0f172a;">${f.name}</p>
        <a href="${f.url}" style="color: #4f46e5; text-decoration: none; font-size: 14px; font-weight: 500;">Download link &rarr;</a>
      </li>`
    ).join('');

    const mailOptions = {
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: email,
      subject: `${fileLinks.length} files shared with you`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; padding: 40px 20px; background-color: #f1f5f9; color: #334155; text-align: center;">
          <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; padding: 30px; border-radius: 16px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
            <div style="background-color: #e0e7ff; height: 60px; width: 60px; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 20px auto;">
              <span style="font-size: 30px;">📚</span>
            </div>
            <h2 style="color: #4f46e5; font-weight: 800; font-size: 24px; margin-bottom: 10px; margin-top: 0;">Files Shared With You</h2>
            <p style="color: #64748b; font-size: 16px; margin-bottom: 30px; line-height: 1.5;">You've been granted access to download ${fileLinks.length} files:</p>
            
            <ul style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; text-align: left; margin: 0; padding-left: 20px;">
              ${listHtml}
            </ul>
          </div>
        </div>
      `
    };

    await transporter.sendMail(mailOptions);
    res.json({ success: true, count: fileLinks.length });
  } catch (err) {
    console.error("Bulk email send error:", err);
    res.status(500).json({ error: "Failed to send email." });
  }
});

// =====================
// ADDITIONAL ENDPOINTS
// =====================

// 11. BULK DELETE FILES
app.post("/admin/bulk-delete", requireAuth, (req, res) => {
  const { files } = req.body; // [{ folder, name }]
  if (!Array.isArray(files) || files.length === 0)
    return res.status(400).json({ error: "Files array required" });

  const db = readDb();
  let deleted = 0;
  const errors = [];

  files.forEach(({ folder, name }) => {
    const targetPath = folder && folder !== "root"
      ? path.join(UPLOAD_PATH, folder, name)
      : path.join(UPLOAD_PATH, name);

    if (!targetPath.startsWith(UPLOAD_PATH)) return errors.push(name);

    try {
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
      }
      const thumbPath = path.join(THUMBNAIL_PATH, `${name}-thumb.webp`);
      if (fs.existsSync(thumbPath)) {
        fs.unlinkSync(thumbPath);
      }
      if (db.files[`${folder || "root"}/${name}`]) {
        delete db.files[`${folder || "root"}/${name}`];
        deleted++;
      }
    } catch (e) {
      errors.push(name);
    }
  });

  writeDb(db);
  logEvent("BULK_DELETE", { count: deleted });
  res.json({ success: true, deleted, errors });
});

// BULK TOGGLE PIN
app.post("/admin/bulk-pin", requireAuth, (req, res) => {
  const { files, isPinned } = req.body;
  if (!Array.isArray(files)) return res.status(400).json({ error: "Files array required" });
  const db = readDb();
  files.forEach(({ folder, name }) => {
    const key = `${folder || "root"}/${name}`;
    if (db.files[key]) db.files[key].isPinned = isPinned;
  });
  writeDb(db);
  logEvent("BULK_TOGGLE_PIN", { count: files.length, isPinned });
  res.json({ success: true });
});

// BULK TOGGLE PRIVACY
app.post("/admin/bulk-privacy", requireAuth, (req, res) => {
  const { files, isPublic } = req.body;
  if (!Array.isArray(files)) return res.status(400).json({ error: "Files array required" });
  const db = readDb();
  files.forEach(({ folder, name }) => {
    const key = `${folder || "root"}/${name}`;
    if (db.files[key]) db.files[key].isPublic = isPublic;
  });
  writeDb(db);
  logEvent("BULK_TOGGLE_PRIVACY", { count: files.length, isPublic });
  res.json({ success: true });
});

// BULK SET EXPIRY
app.post("/admin/bulk-expiry", requireAuth, (req, res) => {
  const { files, expiresAt } = req.body;
  if (!Array.isArray(files)) return res.status(400).json({ error: "Files array required" });
  const db = readDb();
  files.forEach(({ folder, name }) => {
    const key = `${folder || "root"}/${name}`;
    if (db.files[key]) db.files[key].expiresAt = expiresAt;
  });
  writeDb(db);
  logEvent("BULK_SET_EXPIRY", { count: files.length, expiresAt });
  res.json({ success: true });
});

// 12. BULK MOVE FILES
app.post("/admin/bulk-move", requireAuth, (req, res) => {
  const { files, destinationFolder } = req.body; // files: [{ folder, name }]
  if (!Array.isArray(files) || !destinationFolder)
    return res.status(400).json({ error: "Files array and destinationFolder required" });

  const db = readDb();
  const destDir = destinationFolder === "root" ? UPLOAD_PATH : path.join(UPLOAD_PATH, destinationFolder);
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });

  let moved = 0;
  const errors = [];

  files.forEach(({ folder, name }) => {
    const srcPath = folder && folder !== "root"
      ? path.join(UPLOAD_PATH, folder, name)
      : path.join(UPLOAD_PATH, name);
    const destPath = path.join(destDir, name);

    if (!srcPath.startsWith(UPLOAD_PATH) || !destPath.startsWith(UPLOAD_PATH))
      return errors.push(name);

    try {
      if (fs.existsSync(srcPath)) {
        fs.renameSync(srcPath, destPath);
        const oldKey = `${folder || "root"}/${name}`;
        const newKey = `${destinationFolder}/${name}`;
        if (db.files[oldKey]) {
          db.files[newKey] = db.files[oldKey];
          delete db.files[oldKey];
        }
        moved++;
      }
    } catch (e) {
      errors.push(name);
    }
  });

  writeDb(db);
  logEvent("BULK_MOVE", { count: moved, destinationFolder });
  res.json({ success: true, moved, errors });
});

// 13. DELETE FOLDER (recursive)
app.delete("/admin/folder", requireAuth, (req, res) => {
  const { folder } = req.body;
  if (!folder || folder === "root") return res.status(400).json({ error: "Valid folder name required" });

  const targetDir = path.join(UPLOAD_PATH, folder);
  if (!targetDir.startsWith(UPLOAD_PATH)) return res.status(403).json({ error: "Invalid path" });
  if (!fs.existsSync(targetDir)) return res.status(404).json({ error: "Folder not found" });

  // Remove all db entries for this folder
  const db = readDb();
  Object.keys(db.files).forEach(key => {
    if (key.startsWith(`${folder}/`)) delete db.files[key];
  });

  fs.rmSync(targetDir, { recursive: true, force: true });
  writeDb(db);
  logEvent("FOLDER_DELETE", { folder });
  res.json({ success: true, message: `Folder "${folder}" deleted` });
});

// 14. RENAME FOLDER
app.post("/admin/rename-folder", requireAuth, (req, res) => {
  const { oldName, newName } = req.body;
  if (!oldName || !newName) return res.status(400).json({ error: "oldName and newName required" });

  const safeNew = newName.replace(/[^a-zA-Z0-9.\-_]/g, "");
  const srcDir = path.join(UPLOAD_PATH, oldName);
  const destDir = path.join(UPLOAD_PATH, safeNew);

  if (!srcDir.startsWith(UPLOAD_PATH) || !destDir.startsWith(UPLOAD_PATH))
    return res.status(403).json({ error: "Invalid path" });
  if (!fs.existsSync(srcDir)) return res.status(404).json({ error: "Folder not found" });
  if (fs.existsSync(destDir)) return res.status(400).json({ error: "Destination folder already exists" });

  fs.renameSync(srcDir, destDir);

  // Update db keys
  const db = readDb();
  const updatedFiles = {};
  Object.entries(db.files).forEach(([key, val]) => {
    const newKey = key.startsWith(`${oldName}/`) ? key.replace(`${oldName}/`, `${safeNew}/`) : key;
    updatedFiles[newKey] = val;
  });
  db.files = updatedFiles;
  writeDb(db);

  logEvent("FOLDER_RENAME", { oldName, newName: safeNew });
  res.json({ success: true, message: `Folder renamed to "${safeNew}"` });
});

// 15. COPY FILE
app.post("/admin/copy-file", requireAuth, (req, res) => {
  const { file, sourceFolder, destinationFolder } = req.body;
  if (!file || !destinationFolder) return res.status(400).json({ error: "Missing parameters" });

  const srcPath = sourceFolder && sourceFolder !== "root"
    ? path.join(UPLOAD_PATH, sourceFolder, file)
    : path.join(UPLOAD_PATH, file);

  const destDir = destinationFolder === "root" ? UPLOAD_PATH : path.join(UPLOAD_PATH, destinationFolder);
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });

  const ext = path.extname(file);
  const base = path.basename(file, ext);
  const copyName = `${base}-copy${ext}`;
  const destPath = path.join(destDir, copyName);

  if (!srcPath.startsWith(UPLOAD_PATH) || !destPath.startsWith(UPLOAD_PATH))
    return res.status(403).json({ error: "Invalid path" });
  if (!fs.existsSync(srcPath)) return res.status(404).json({ error: "Source file not found" });

  fs.copyFileSync(srcPath, destPath);

  const db = readDb();
  const srcKey = `${sourceFolder || "root"}/${file}`;
  db.files[`${destinationFolder}/${copyName}`] = { ...(db.files[srcKey] || {}), downloads: 0 };
  writeDb(db);

  logEvent("FILE_COPY", { file, sourceFolder, destinationFolder });
  res.json({ success: true, newName: copyName, folder: destinationFolder });
});

// 15a. GET FILE CONTENT
app.get("/admin/file-content", requireAuth, (req, res) => {
  const { folder, name } = req.query;
  if (!name) return res.status(400).json({ error: "Missing parameters" });

  const filePath = folder && folder !== "root"
    ? path.join(UPLOAD_PATH, folder, name)
    : path.join(UPLOAD_PATH, name);

  if (!filePath.startsWith(UPLOAD_PATH)) {
    return res.status(403).json({ error: "Invalid path" });
  }

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: "File not found" });
  }

  try {
    const content = fs.readFileSync(filePath, "utf8");
    res.send(content);
  } catch (err) {
    console.error("Read file error:", err);
    res.status(500).json({ error: "Failed to read file" });
  }
});

// 15b. SAVE FILE CONTENT
app.post("/admin/save-file", requireAuth, (req, res) => {
  const { folder, name, content } = req.body;
  if (!name || content === undefined) return res.status(400).json({ error: "Missing parameters" });

  const filePath = folder && folder !== "root"
    ? path.join(UPLOAD_PATH, folder, name)
    : path.join(UPLOAD_PATH, name);

  if (!filePath.startsWith(UPLOAD_PATH)) {
    return res.status(403).json({ error: "Invalid path" });
  }

  try {
    fs.writeFileSync(filePath, content, "utf8");
    const db = readDb();
    // writeDb triggers rebuildFileCache so file sizes get updated automatically
    writeDb(db);
    logEvent("FILE_EDIT", { folder, name });
    res.json({ success: true });
  } catch (err) {
    console.error("Save file error:", err);
    res.status(500).json({ error: "Failed to save file" });
  }
});

// 15c. RUN PYTHON FILE (server-side execution)
app.post("/admin/run-python", requireAuth, (req, res) => {
  const { folder, name } = req.body;
  if (!name) return res.status(400).json({ error: "Missing parameters" });

  const filePath = folder && folder !== "root"
    ? path.join(UPLOAD_PATH, folder, name)
    : path.join(UPLOAD_PATH, name);

  if (!filePath.startsWith(UPLOAD_PATH))
    return res.status(403).json({ error: "Invalid path" });
  if (!fs.existsSync(filePath))
    return res.status(404).json({ error: "File not found" });

  const pythonCmd = process.platform === "win32" ? "python" : "python3";
  let stdout = "";
  let stderr = "";
  let finished = false;

  const proc = spawn(pythonCmd, [filePath], {
    env: { ...process.env, PYGAME_HIDE_SUPPORT_PROMPT: "1" },
    timeout: 15000
  });

  proc.stdout.on("data", (data) => { stdout += data.toString(); });
  proc.stderr.on("data", (data) => { stderr += data.toString(); });

  const finish = (exitCode) => {
    if (finished) return;
    finished = true;
    logEvent("PYTHON_RUN", { folder, name, exitCode });
    res.json({ output: stdout, error: stderr, exitCode });
  };

  proc.on("close", finish);
  proc.on("error", (err) => {
    if (finished) return;
    finished = true;
    if (err.code === "ENOENT") {
      res.status(500).json({ error: "Python is not installed on the server." });
    } else {
      res.status(500).json({ error: err.message });
    }
  });

  // Hard timeout
  setTimeout(() => {
    if (!finished) {
      proc.kill("SIGKILL");
      finish(-1);
    }
  }, 15000);
});

// 16. SEARCH FILES
app.get("/admin/search", requireAuth, (req, res) => {
  const { q = "", type = "", folder = "" } = req.query;
  let files = fileCache;

  if (q) files = files.filter(f => f.name.toLowerCase().includes(q.toLowerCase()));
  if (type) files = files.filter(f => f.type === type);
  if (folder) files = files.filter(f => f.folder === folder);

  res.json(files.slice(0, 200));
});

// 17. GET FILES IN A SPECIFIC FOLDER
app.get("/admin/folder/:name", requireAuth, (req, res) => {
  const folderName = req.params.name;
  const folderPath = folderName === "root" ? UPLOAD_PATH : path.join(UPLOAD_PATH, folderName);

  if (!folderPath.startsWith(UPLOAD_PATH)) return res.status(403).json({ error: "Invalid path" });
  if (!fs.existsSync(folderPath)) return res.status(404).json({ error: "Folder not found" });

  const files = fileCache.filter(f => f.folder === folderName);
  res.json(files);
});

// 18. UPDATE FILE METADATA (tags / notes)
app.post("/admin/file-meta", requireAuth, (req, res) => {
  const { folder, name, tags, note } = req.body;
  if (!name) return res.status(400).json({ error: "File name required" });

  const db = readDb();
  const fileKey = `${folder || "root"}/${name}`;
  db.files[fileKey] = {
    ...(db.files[fileKey] || { isPublic: true, downloads: 0 }),
    tags: tags ?? db.files[fileKey]?.tags ?? [],
    note: note ?? db.files[fileKey]?.note ?? ""
  };
  writeDb(db);

  logEvent("FILE_META_UPDATE", { folder, name, tags, note });
  res.json({ success: true });
});

// 19. STORAGE CLEANUP — remove orphaned db.json entries
app.post("/admin/cleanup", requireAuth, (req, res) => {
  const db = readDb();
  let removed = 0;

  Object.keys(db.files).forEach(key => {
    const [folder, ...nameParts] = key.split("/");
    const name = nameParts.join("/");
    const filePath = folder === "root"
      ? path.join(UPLOAD_PATH, name)
      : path.join(UPLOAD_PATH, folder, name);

    if (!fs.existsSync(filePath)) {
      delete db.files[key];
      removed++;
    }
  });

  writeDb(db);
  logEvent("STORAGE_CLEANUP", { orphansRemoved: removed });
  res.json({ success: true, orphansRemoved: removed });
});

// 20. RECENT FILES (last N uploaded, across all folders)
app.get("/admin/recent", requireAuth, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 20, 100);
  res.json(fileCache.slice(0, limit));
});

// 21. SERVER DISK INFO
app.get("/admin/disk-info", requireAuth, (req, res) => {
  try {
    const files = fileCache;
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    const typeBreakdown = files.reduce((acc, f) => {
      acc[f.type] = (acc[f.type] || 0) + f.size;
      return acc;
    }, {});
    const folderBreakdown = files.reduce((acc, f) => {
      if (!acc[f.folder]) acc[f.folder] = { count: 0, bytes: 0 };
      acc[f.folder].count++;
      acc[f.folder].bytes += f.size;
      return acc;
    }, {});
    res.json({
      totalBytes,
      totalMB: (totalBytes / 1024 / 1024).toFixed(2),
      totalFiles: files.length,
      typeBreakdown,
      folderBreakdown,
      uploadPath: UPLOAD_PATH
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 22. CLEAR AUDIT LOGS
app.delete("/admin/logs", requireAuth, (req, res) => {
  const db = readDb();
  db.logs = [];
  writeDb(db);
  res.json({ success: true, message: "Logs cleared" });
});

// 23. GET TRASHED FILES
app.get("/admin/trash", requireAuth, (req, res) => {
  const db = readDb();
  const trashItems = Object.entries(db.trash).map(([trashedName, info]) => ({
    trashedName,
    ...info
  }));
  res.json(trashItems);
});

// 24. RESTORE FILE FROM TRASH
app.post("/admin/trash/restore", requireAuth, (req, res) => {
  const { trashedName } = req.body;
  if (!trashedName) return res.status(400).json({ error: "trashedName required" });

  const db = readDb();
  const info = db.trash[trashedName];
  if (!info) return res.status(404).json({ error: "File not found in trash" });

  const srcPath = path.join(TRASH_PATH, trashedName);
  const destPath = info.originalPath;

  if (!fs.existsSync(srcPath)) {
    delete db.trash[trashedName];
    writeDb(db);
    return res.status(404).json({ error: "Physical file missing in trash" });
  }

  // Ensure target folder exists
  const targetDir = path.dirname(destPath);
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  // Restore file
  fs.renameSync(srcPath, destPath);

  // Restore thumbnail if it existed
  if (info.hasThumb) {
    const thumbName = `${info.originalName}-thumb.webp`;
    const srcThumbPath = path.join(TRASH_PATH, `${trashedName}-thumb.webp`);
    const destThumbPath = path.join(THUMBNAIL_PATH, thumbName);
    if (fs.existsSync(srcThumbPath)) {
      fs.renameSync(srcThumbPath, destThumbPath);
    }
  }

  // Re-register file in active db.files
  const fileKey = `${info.originalFolder}/${info.originalName}`;
  db.files[fileKey] = {
    isPublic: true,
    downloads: 0,
    pinned: false,
    tags: [],
    note: "",
    expiresAt: null
  };

  delete db.trash[trashedName];
  writeDb(db);

  logEvent("FILE_RESTORE", { folder: info.originalFolder, name: info.originalName });
  res.json({ success: true, message: "File restored successfully" });
});

// 25. EMPTY TRASH
app.delete("/admin/trash/empty", requireAuth, (req, res) => {
  const db = readDb();
  let deletedCount = 0;

  Object.keys(db.trash).forEach((trashedName) => {
    const filePath = path.join(TRASH_PATH, trashedName);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    const thumbPath = path.join(TRASH_PATH, `${trashedName}-thumb.webp`);
    if (fs.existsSync(thumbPath)) {
      fs.unlinkSync(thumbPath);
    }

    deletedCount++;
  });

  db.trash = {};
  writeDb(db);

  logEvent("TRASH_EMPTY", { count: deletedCount });
  res.json({ success: true, message: `Trash cleared. Deleted ${deletedCount} files.` });
});

// 26. TOGGLE PIN/FAVORITE
app.post("/admin/toggle-pin", requireAuth, (req, res) => {
  const { folder, name } = req.body;
  if (!name) return res.status(400).json({ error: "File name required" });

  const db = readDb();
  const fileKey = `${folder || "root"}/${name}`;
  if (!db.files[fileKey]) {
    db.files[fileKey] = { isPublic: true, downloads: 0, pinned: false, tags: [], note: "", expiresAt: null };
  }

  const isPinned = !db.files[fileKey].pinned;
  db.files[fileKey].pinned = isPinned;
  writeDb(db);

  logEvent("FILE_PIN_TOGGLE", { folder, name, pinned: isPinned });
  res.json({ success: true, pinned: isPinned });
});

// 27. UPDATE FOLDER METADATA (Custom color, icon, note)
app.post("/admin/folder-meta", requireAuth, (req, res) => {
  const { folder, color, icon, note } = req.body;
  if (!folder || folder === "root") return res.status(400).json({ error: "Valid folder name required" });

  const db = readDb();
  db.folders[folder] = {
    ...(db.folders[folder] || {}),
    color: color ?? db.folders[folder]?.color ?? "",
    icon: icon ?? db.folders[folder]?.icon ?? "",
    note: note ?? db.folders[folder]?.note ?? ""
  };
  writeDb(db);

  logEvent("FOLDER_META_UPDATE", { folder, color, icon, note });
  res.json({ success: true });
});

// 28. SET FILE EXPIRATION
app.post("/admin/set-expiry", requireAuth, (req, res) => {
  const { folder, name, expiresAt } = req.body; // expiresAt is ISO string or null
  if (!name) return res.status(400).json({ error: "File name required" });

  const db = readDb();
  const fileKey = `${folder || "root"}/${name}`;
  if (!db.files[fileKey]) {
    db.files[fileKey] = { isPublic: true, downloads: 0, pinned: false, tags: [], note: "", expiresAt: null };
  }

  db.files[fileKey].expiresAt = expiresAt ? new Date(expiresAt).toISOString() : null;
  writeDb(db);

  logEvent("FILE_EXPIRY_SET", { folder, name, expiresAt });
  res.json({ success: true, expiresAt: db.files[fileKey].expiresAt });
});

// 29. WEBHOOK CONFIGURATION
app.post("/admin/webhook-config", requireAuth, (req, res) => {
  const { webhookUrl } = req.body;

  const db = readDb();
  db.webhookUrl = webhookUrl || "";
  writeDb(db);

  logEvent("WEBHOOK_CONFIG_UPDATE", { webhookUrl: db.webhookUrl });
  res.json({ success: true, webhookUrl: db.webhookUrl });
});

app.post("/admin/settings/discord-webhook", requireAuth, (req, res) => {
  const { discordWebhookUrl } = req.body;

  const db = readDb();
  if (!db.settings) db.settings = {};
  db.settings.discordWebhookUrl = discordWebhookUrl || "";
  writeDb(db);

  logEvent("DISCORD_WEBHOOK_UPDATE", { discordWebhookUrl: db.settings.discordWebhookUrl });
  res.json({ success: true, discordWebhookUrl: db.settings.discordWebhookUrl });
});

// 30. GET WEBHOOK CONFIG
app.get("/admin/webhook-config", requireAuth, (req, res) => {
  const db = readDb();
  res.json({ webhookUrl: db.webhookUrl || "" });
});

// 31. FILE INTEGRITY VERIFICATION
app.get("/admin/file-integrity", requireAuth, (req, res) => {
  const { folder, name } = req.query;
  if (!name) return res.status(400).json({ error: "File name required" });

  const filePath = folder && folder !== "root"
    ? path.join(UPLOAD_PATH, folder, name)
    : path.join(UPLOAD_PATH, name);

  if (!filePath.startsWith(UPLOAD_PATH) || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: "Physical file not found" });
  }

  try {
    const fileBuffer = fs.readFileSync(filePath);
    const calculatedHash = crypto.createHash("sha256").update(fileBuffer).digest("hex");

    const db = readDb();
    const fileKey = `${folder || "root"}/${name}`;
    const storedHash = db.files[fileKey]?.hash;

    // Cache computed hash if not already cached
    if (db.files[fileKey] && !storedHash) {
      db.files[fileKey].hash = calculatedHash;
      writeDb(db);
    }

    const intact = !storedHash || storedHash === calculatedHash;

    res.json({
      intact,
      calculatedHash,
      storedHash: storedHash || calculatedHash,
      size: fileBuffer.length
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 32. ZIP MULTIPLE FILES & FOLDERS
app.post("/admin/zip", requireAuth, (req, res) => {
  const { files, zipName } = req.body; // files: [{ folder, name }]
  if (!Array.isArray(files) || files.length === 0) {
    return res.status(400).json({ error: "Files array required" });
  }

  const resolvedUploadPath = path.resolve(UPLOAD_PATH);
  const outputName = zipName ? `${zipName.replace(/[^a-zA-Z0-9.\-_]/g, "_")}.zip` : `archive-${Date.now()}.zip`;

  // --- Step 1: Validate which files actually exist (before touching the response) ---
  const validFiles = files.map(({ folder, name }) => {
    const filePath = path.resolve(
      folder && folder !== "root"
        ? path.join(UPLOAD_PATH, folder, name)
        : path.join(UPLOAD_PATH, name)
    );
    return { folder, name, filePath, exists: filePath.startsWith(resolvedUploadPath) && fs.existsSync(filePath) };
  }).filter(f => f.exists);

  if (validFiles.length === 0) {
    return res.status(404).json({ error: "No accessible files found to zip" });
  }

  // --- Step 2: Set up archive and pipe to response ---
  const archive = new archiver.ZipArchive({ zlib: { level: 9 } });

  archive.on("error", (err) => {
    console.error("Archive error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to create archive: " + err.message });
    }
  });

  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${outputName}"`);
  archive.pipe(res);

  // --- Step 3: Add files to archive ---
  const db = readDb();
  validFiles.forEach(({ folder, name, filePath }) => {
    const stats = fs.statSync(filePath);
    if (stats.isDirectory()) {
      archive.directory(filePath, name);
    } else {
      archive.file(filePath, { name });
    }

    // Record download analytics
    try {
      const dateStr = new Date().toISOString().split("T")[0];
      db.analytics.totalDownloads = (db.analytics.totalDownloads || 0) + stats.size;
      if (!db.analytics.dailyStats[dateStr]) {
        db.analytics.dailyStats[dateStr] = { uploads: 0, downloads: 0 };
      }
      db.analytics.dailyStats[dateStr].downloads = (db.analytics.dailyStats[dateStr].downloads || 0) + stats.size;
    } catch (e) { }
  });

  writeDb(db);
  logEvent("BULK_ZIP_DOWNLOAD", { fileCount: validFiles.length, outputName });

  // --- Step 4: Finalize ---
  archive.finalize();
});

// =====================
// EXPIRED FILES AUTO-CLEANUP TASK
// =====================
setInterval(() => {
  const db = readDb();
  let changed = false;
  const now = new Date();

  Object.entries(db.files).forEach(([fileKey, meta]) => {
    if (meta.expiresAt && new Date(meta.expiresAt) < now) {
      const [folder, ...nameParts] = fileKey.split("/");
      const name = nameParts.join("/");

      const filePath = folder === "root"
        ? path.join(UPLOAD_PATH, name)
        : path.join(UPLOAD_PATH, folder, name);

      if (fs.existsSync(filePath)) {
        try {
          // Move to Trash automatically instead of hard delete! This is super safe.
          const trashedName = `${Date.now()}-${name}`;
          const destPath = path.join(TRASH_PATH, trashedName);

          fs.renameSync(filePath, destPath);

          const thumbPath = path.join(THUMBNAIL_PATH, `${name}-thumb.webp`);
          let hasThumb = false;
          if (fs.existsSync(thumbPath)) {
            const destThumbPath = path.join(TRASH_PATH, `${trashedName}-thumb.webp`);
            fs.renameSync(thumbPath, destThumbPath);
            hasThumb = true;
          }

          db.trash[trashedName] = {
            originalPath: filePath,
            originalFolder: folder,
            originalName: name,
            trashedAt: new Date().toISOString(),
            size: fs.statSync(destPath).size,
            hasThumb
          };

          delete db.files[fileKey];
          changed = true;
          console.log(`🧹 Auto-expiry: Moved expired file ${fileKey} to Trash.`);
        } catch (e) {
          console.error(`Failed to auto-expire file ${fileKey}:`, e);
        }
      } else {
        delete db.files[fileKey];
        changed = true;
      }
    }
  });

  if (changed) {
    writeDb(db);
  }
}, 30 * 60 * 1000); // Run every 30 minutes

// 33. ANALYTICS DASHBOARD DATA
app.get("/admin/analytics", requireAuth, (req, res) => {
  try {
    const db = readDb();
    const files = fileCache;

    // File type distribution
    const typeStats = files.reduce((acc, f) => {
      acc[f.type] = (acc[f.type] || 0) + 1;
      return acc;
    }, {});

    // Size by type
    const sizeByType = files.reduce((acc, f) => {
      acc[f.type] = (acc[f.type] || 0) + f.size;
      return acc;
    }, {});

    // Public vs Private count
    const publicCount = files.filter(f => f.isPublic).length;
    const privateCount = files.length - publicCount;

    // Pinned count
    const pinnedCount = files.filter(f => f.pinned).length;

    // Files with expiry set
    const withExpiryCount = files.filter(f => f.expiresAt).length;

    // Top 5 folders by file count
    const folderCounts = {};
    files.forEach(f => {
      folderCounts[f.folder] = (folderCounts[f.folder] || 0) + 1;
    });
    const topFolders = Object.entries(folderCounts)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 5)
      .map(([folder, count]) => ({ folder, count }));

    // Daily stats (last 30 days)
    const today = new Date();
    const last30Days = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split("T")[0];
      const dayData = db.analytics.dailyStats[dateStr] || { uploads: 0, downloads: 0 };
      last30Days.push({
        date: dateStr,
        uploads: dayData.uploads || 0,
        downloads: dayData.downloads || 0
      });
    }

    // Trash size
    const trashCount = Object.keys(db.trash).length;

    res.json({
      summary: {
        totalFiles: files.length,
        totalSizeBytes: files.reduce((s, f) => s + f.size, 0),
        publicCount,
        privateCount,
        pinnedCount,
        withExpiryCount,
        trashCount,
        totalUploadsBytes: db.analytics.totalUploads || 0,
        totalDownloadsBytes: db.analytics.totalDownloads || 0
      },
      typeStats,
      sizeByType,
      topFolders,
      last30Days
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 34. STORAGE TREND (hourly/daily bandwidth summary)
app.get("/admin/storage-trend", requireAuth, (req, res) => {
  try {
    const db = readDb();
    const days = Math.min(parseInt(req.query.days) || 7, 90);
    const today = new Date();
    const result = [];

    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split("T")[0];
      const day = db.analytics.dailyStats[dateStr] || { uploads: 0, downloads: 0 };
      result.push({
        date: dateStr,
        uploadsMB: ((day.uploads || 0) / 1024 / 1024).toFixed(2),
        downloadsMB: ((day.downloads || 0) / 1024 / 1024).toFixed(2),
        uploadsBytes: day.uploads || 0,
        downloadsBytes: day.downloads || 0
      });
    }

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 35. FIND DUPLICATE FILES (by SHA256 hash)
app.get("/admin/duplicates", requireAuth, (req, res) => {
  try {
    const db = readDb();
    const hashMap = {};

    // Group file keys by their stored hash
    Object.entries(db.files).forEach(([key, meta]) => {
      if (meta.hash) {
        if (!hashMap[meta.hash]) hashMap[meta.hash] = [];
        hashMap[meta.hash].push(key);
      }
    });

    // Only return groups with 2+ files (actual duplicates)
    const duplicates = Object.entries(hashMap)
      .filter(([, keys]) => keys.length > 1)
      .map(([hash, keys]) => ({
        hash,
        count: keys.length,
        files: keys.map(key => {
          const [folder, ...nameParts] = key.split("/");
          return { folder, name: nameParts.join("/"), key };
        })
      }));

    res.json({ duplicateGroups: duplicates.length, duplicates });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 36. SEARCH FILES BY TAGS
app.get("/admin/tag-search", requireAuth, (req, res) => {
  const { tags } = req.query; // comma-separated tags
  if (!tags) return res.status(400).json({ error: "tags query parameter required" });

  const searchTags = tags.split(",").map(t => t.trim().toLowerCase()).filter(Boolean);
  const results = fileCache.filter(f =>
    f.tags && f.tags.some(tag => searchTags.includes(tag.toLowerCase()))
  );
  res.json(results);
});

// 37. BULK TAG FILES
app.post("/admin/bulk-tag", requireAuth, (req, res) => {
  const { files, tags, mode } = req.body; // files: [{folder,name}], tags: string[], mode: 'add'|'replace'|'remove'
  if (!Array.isArray(files) || !Array.isArray(tags))
    return res.status(400).json({ error: "files array and tags array required" });

  const db = readDb();
  let updated = 0;

  files.forEach(({ folder, name }) => {
    const fileKey = `${folder || "root"}/${name}`;
    if (!db.files[fileKey]) {
      db.files[fileKey] = { isPublic: true, downloads: 0, pinned: false, tags: [], note: "", expiresAt: null };
    }
    const existing = db.files[fileKey].tags || [];
    if (mode === "replace") {
      db.files[fileKey].tags = tags;
    } else if (mode === "remove") {
      db.files[fileKey].tags = existing.filter(t => !tags.includes(t));
    } else {
      // 'add' (default): merge, no duplicates
      const merged = Array.from(new Set([...existing, ...tags]));
      db.files[fileKey].tags = merged;
    }
    updated++;
  });

  writeDb(db);
  logEvent("BULK_TAG", { count: updated, tags, mode: mode || "add" });
  res.json({ success: true, updated });
});

// 38. GET ALL PINNED FILES
app.get("/admin/pinned", requireAuth, (req, res) => {
  const pinned = fileCache.filter(f => f.pinned);
  res.json(pinned);
});

// 39. FORCE FILE CACHE REBUILD
app.post("/admin/cache-refresh", requireAuth, async (req, res) => {
  try {
    await rebuildFileCache();
    res.json({ success: true, cachedFiles: fileCache.length, message: "Cache rebuilt successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// CREATE FOLDER
app.post("/admin/create-folder", requireAuth, (req, res) => {
  try {
    const { folder } = req.body;
    if (!folder) return res.status(400).json({ error: "Folder name required" });
    
    const db = readDb();
    if (!db.folders) db.folders = {};
    if (!db.folders[folder]) {
      db.folders[folder] = { 
        createdAt: new Date().toISOString(),
        owner: req.user.email
      };
      writeDb(db);
    }
    
    // Also create physical directory
    const physicalPath = path.join(UPLOAD_PATH, folder);
    if (!fs.existsSync(physicalPath)) {
      fs.mkdirSync(physicalPath, { recursive: true });
    }
    
    res.json({ success: true, folder });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET FILES FOR FOLDER
app.get("/admin/folder/:folder", requireAuth, (req, res) => {
  try {
    const { folder } = req.params;
    const files = fileCache.filter(f => f.folder === folder);
    const filteredFiles = (req.user.role === "super_admin" || req.user.role === "admin")
      ? files
      : files.filter(f => f.owner === req.user.email);
    res.json(filteredFiles);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 40. FOLDER TREE (hierarchical folder structure with counts)
app.get("/admin/folder-tree", requireAuth, (req, res) => {
  try {
    const isAdmin = req.user.role === "super_admin" || req.user.role === "admin";
    if (!isAdmin && req.user.permissions && req.user.permissions.canAccessFolders === false) {
      return res.status(403).json({ error: "Access denied: Folders access has been disabled for your account.", blocked: true });
    }
    const db = readDb();
    const files = (req.user.role === "super_admin" || req.user.role === "admin")
      ? fileCache
      : fileCache.filter(f => f.owner === req.user.email);

    const tree = {};

    function addPathToTree(fullPath, isRoot = false) {
      const parts = isRoot ? ["root"] : fullPath.split("/");
      let node = tree;
      parts.forEach((part, idx) => {
        if (!node[part]) {
          node[part] = {
            name: part,
            path: parts.slice(0, idx + 1).join("/"),
            fileCount: 0,
            sizeBytes: 0,
            meta: db.folders && db.folders[parts.slice(0, idx + 1).join("/")] ? db.folders[parts.slice(0, idx + 1).join("/")] : {},
            children: {}
          };
        }
        node = node[part].children;
      });
    }

    // 1. Always ensure root exists
    addPathToTree("root", true);

    // 2. Add all physical folders
    function getDirectories(dirPath) {
      if (!fs.existsSync(dirPath)) return;
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      entries.forEach((entry) => {
        if (entry.name === "db.json" || entry.name === "deployments" || entry.name === "node_modules" || entry.name.startsWith("_") || entry.name.startsWith(".")) return;
        if (entry.isDirectory()) {
          const fullPath = path.join(dirPath, entry.name);
          const relativePath = path.relative(UPLOAD_PATH, fullPath).replace(/\\/g, "/");
          
          const isAdmin = req.user.role === "super_admin" || req.user.role === "admin";
          const folderMeta = db.folders && db.folders[relativePath] ? db.folders[relativePath] : {};
          const owner = folderMeta.owner || "setupg98@gmail.com";
          
          if (isAdmin || owner === req.user.email) {
            addPathToTree(relativePath);
          }
          getDirectories(fullPath);
        }
      });
    }
    getDirectories(UPLOAD_PATH);

    // 3. Add files (populating sizes and counts)
    files.forEach(f => {
      const parts = f.folder === "root" ? ["root"] : f.folder.split("/");
      let node = tree;
      parts.forEach((part, idx) => {
        if (!node[part]) {
          node[part] = {
            name: part,
            path: parts.slice(0, idx + 1).join("/"),
            fileCount: 0,
            sizeBytes: 0,
            meta: db.folders && db.folders[parts.slice(0, idx + 1).join("/")] ? db.folders[parts.slice(0, idx + 1).join("/")] : {},
            children: {}
          };
        }
        node[part].fileCount++;
        node[part].sizeBytes += f.size;
        node = node[part].children;
      });
    });

    // Flatten children objects to arrays
    function flattenTree(node) {
      return Object.values(node).map(n => ({
        ...n,
        children: flattenTree(n.children)
      }));
    }

    res.json(flattenTree(tree));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 41. FILE PREVIEW METADATA (for sharing, SEO, OG tags)
app.get("/admin/preview-meta/:folder/:name", requireAuth, (req, res) => {
  const { folder, name } = req.params;
  const filePath = folder === "root"
    ? path.join(UPLOAD_PATH, name)
    : path.join(UPLOAD_PATH, folder, name);

  if (!filePath.startsWith(UPLOAD_PATH) || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: "File not found" });
  }

  const stat = fs.statSync(filePath);
  const db = readDb();
  const fileKey = `${folder}/${name}`;
  const meta = db.files[fileKey] || {};
  const ext = path.extname(name).toLowerCase();

  let type = "unknown";
  if ([".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg"].includes(ext)) type = "image";
  else if ([".mp4", ".webm", ".mov"].includes(ext)) type = "video";
  else if ([".mp3", ".wav", ".ogg", ".flac", ".aac"].includes(ext)) type = "audio";
  else if ([".pdf"].includes(ext)) type = "pdf";
  else if ([".zip", ".tar", ".gz", ".rar", ".7z", ".tar.gz", ".tar.bz2"].includes(ext)) type = "archive";
  else if ([".apk", ".aab", ".exe", ".msi", ".dmg", ".pkg", ".deb", ".rpm", ".ipa", ".appx", ".appxbundle", ".msix", ".msixbundle", ".wgt", ".tpk", ".ipk", ".appimage", ".crx", ".xpi"].includes(ext)) type = "installer";
  else type = "code";

  const thumbFilename = `${name}-thumb.webp`;
  const hasThumb = fs.existsSync(path.join(THUMBNAIL_PATH, thumbFilename));

  res.json({
    name,
    folder,
    type,
    ext: ext.slice(1),
    sizeBytes: stat.size,
    sizeMB: (stat.size / 1024 / 1024).toFixed(2),
    createdAt: stat.birthtime,
    modifiedAt: stat.mtime,
    isPublic: meta.isPublic !== false,
    downloads: meta.downloads || 0,
    pinned: !!meta.pinned,
    tags: meta.tags || [],
    note: meta.note || "",
    expiresAt: meta.expiresAt || null,
    hash: meta.hash || null,
    thumbnailUrl: hasThumb ? (db.settings?.customBaseUrl ? `${db.settings.customBaseUrl}/thumbnails/${thumbFilename}` : `/thumbnails/${thumbFilename}`) : null,
    fileUrl: db.settings?.customBaseUrl ? `${db.settings.customBaseUrl}/file-serve/${folder}/${name}` : `/file-serve/${folder}/${name}`,
    downloadUrl: db.settings?.customBaseUrl ? `${db.settings.customBaseUrl}/file-download/${folder}/${name}` : `/file-download/${folder}/${name}`
  });
});

// =====================
// SYSTEM CONFIGURATION (ADMIN SETTINGS)
// =====================
app.get("/admin/settings", requireAuth, (req, res) => {
  const db = readDb();
  res.json(db.settings || { allowedOrigins: [] });
});

app.post("/admin/settings/origins", requireAuth, (req, res) => {
  try {
    const { origin } = req.body;
    if (!origin || typeof origin !== 'string') return res.status(400).json({ error: "Invalid origin" });
    // Basic URL validation
    if (!origin.startsWith("http://") && !origin.startsWith("https://")) {
      return res.status(400).json({ error: "Origin must start with http:// or https://" });
    }
    const db = readDb();
    if (!db.settings.allowedOrigins) db.settings.allowedOrigins = [];
    if (!db.settings.allowedOrigins.includes(origin.trim())) {
      db.settings.allowedOrigins.push(origin.trim());
      dynamicOrigins = db.settings.allowedOrigins; // Update in-memory CORS list
      writeDb(db);
      logEvent("ORIGIN_ADDED", { origin });
    }
    res.json({ success: true, allowedOrigins: db.settings.allowedOrigins });
  } catch (err) {
    console.error("[add-origin] Error:", err.message);
    res.status(500).json({ error: "Server error while saving origin", detail: err.message });
  }
});

app.delete("/admin/settings/origins", requireAuth, (req, res) => {
  const { origin } = req.body;
  const db = readDb();
  if (db.settings?.allowedOrigins) {
    db.settings.allowedOrigins = db.settings.allowedOrigins.filter(o => o !== origin);
    dynamicOrigins = db.settings.allowedOrigins; // Update in-memory
    writeDb(db);
    logEvent("ORIGIN_REMOVED", { origin });
  }
  res.json({ success: true, allowedOrigins: db.settings?.allowedOrigins || [] });
});

app.post("/admin/settings/base-url", requireAuth, (req, res) => {
  const { customBaseUrl } = req.body;
  const db = readDb();
  if (!db.settings) db.settings = {};
  
  // Format the URL to remove trailing slashes
  let formattedUrl = (customBaseUrl || "").trim();
  if (formattedUrl && formattedUrl.endsWith("/")) {
    formattedUrl = formattedUrl.slice(0, -1);
  }
  
  db.settings.customBaseUrl = formattedUrl;
  writeDb(db);
  logEvent("CUSTOM_BASE_URL_UPDATED", { customBaseUrl: formattedUrl });
  res.json({ success: true, customBaseUrl: formattedUrl });
});

app.post("/admin/settings/emails", requireAuth, (req, res) => {
  const { email } = req.body;
  if (!email || typeof email !== 'string') return res.status(400).json({ error: "Invalid email" });
  const db = readDb();
  if (!db.settings.allowedEmails) db.settings.allowedEmails = ["setupg98@gmail.com", "support@subhanh.com", "support@subhan.tech"];
  if (!db.settings.allowedEmails.includes(email.toLowerCase().trim())) {
    db.settings.allowedEmails.push(email.toLowerCase().trim());
    writeDb(db);
    logEvent("EMAIL_ADDED", { email: email.toLowerCase().trim() });
  }
  res.json({ success: true, allowedEmails: db.settings.allowedEmails });
});

app.delete("/admin/settings/emails", requireAuth, (req, res) => {
  const { email } = req.body;
  const db = readDb();
  if (db.settings?.allowedEmails) {
    db.settings.allowedEmails = db.settings.allowedEmails.filter(e => e !== email.toLowerCase().trim());
    writeDb(db);
    logEvent("EMAIL_REMOVED", { email: email.toLowerCase().trim() });
  }
  res.json({ success: true, allowedEmails: db.settings?.allowedEmails || [] });
});

app.post("/admin/settings/notifications/toggle", requireAuth, (req, res) => {
  const { enabled, type } = req.body;
  const db = readDb();
  if (!db.settings) db.settings = {};
  
  if (type === 'discord') {
    db.settings.discordNotificationsEnabled = !!enabled;
  } else {
    db.settings.emailNotificationsEnabled = !!enabled;
  }
  
  writeDb(db);
  logEvent("NOTIFICATIONS_TOGGLED", { enabled: !!enabled, type });
  res.json({ 
    success: true, 
    emailNotificationsEnabled: db.settings.emailNotificationsEnabled,
    discordNotificationsEnabled: db.settings.discordNotificationsEnabled
  });
});

app.post("/admin/settings/notifications/emails", requireAuth, (req, res) => {
  const { email } = req.body;
  if (!email || typeof email !== 'string') return res.status(400).json({ error: "Invalid email" });
  const db = readDb();
  if (!db.settings.notificationEmails) db.settings.notificationEmails = ["support@subhanh.com", "support@subhan.tech"];
  if (!db.settings.notificationEmails.includes(email.toLowerCase().trim())) {
    db.settings.notificationEmails.push(email.toLowerCase().trim());
    writeDb(db);
    logEvent("NOTIFICATION_EMAIL_ADDED", { email: email.toLowerCase().trim() });
  }
  res.json({ success: true, notificationEmails: db.settings.notificationEmails });
});

app.delete("/admin/settings/notifications/emails", requireAuth, (req, res) => {
  const { email } = req.body;
  const db = readDb();
  if (db.settings?.notificationEmails) {
    db.settings.notificationEmails = db.settings.notificationEmails.filter(e => e !== email.toLowerCase().trim());
    writeDb(db);
    logEvent("NOTIFICATION_EMAIL_REMOVED", { email: email.toLowerCase().trim() });
  }
  res.json({ success: true, notificationEmails: db.settings?.notificationEmails || [] });
});

app.post("/admin/settings/notifications/preferences", requireAuth, (req, res) => {
  const { preferences } = req.body;
  if (!preferences || typeof preferences !== 'object') {
    return res.status(400).json({ error: "Invalid preferences object" });
  }
  const db = readDb();
  if (!db.settings) db.settings = {};
  db.settings.notificationPreferences = {
    ...db.settings.notificationPreferences,
    ...preferences,
  };
  writeDb(db);
  logEvent("NOTIFICATION_PREFERENCES_UPDATED", { preferences });
  res.json({ success: true, notificationPreferences: db.settings.notificationPreferences });
});


// =====================
// USER AUTH DATABASE API
// =====================

const FIREBASE_WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || "";

// Middleware: require a valid JWT token from the requesting user
const requireUserAuth = async (req, res, next) => {
  const authHeader = req.headers["authorization"];
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing Bearer token" });
  }
  const token = authHeader.split(" ")[1];
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || "default_secret");
    const dbData = readDb();
    
    // Check if user is suspended or invalid
    const identifier = decoded.uid || decoded.email;
    const userInDb = dbData.users?.[identifier] || 
                     dbData.users?.[decoded.email] || 
                     Object.values(dbData.users || {}).find(u => u.uid === decoded.uid || u.email === decoded.email);
    
    if (userInDb && userInDb.suspended) {
      return res.status(403).json({ error: "Your account has been suspended." });
    }
    
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
};

// =====================
// SELF-CONTAINED INVITE REGISTRATION PAGE
// GET  /register?invite=TOKEN  → serve registration form (or expired page)
// POST /register               → process registration, expire the token, show success
// =====================

function buildRegisterPage({ state, token = "", role = "", errorMsg = "", name = "" }) {
  const roleLabels = { super_admin: "Super Admin", admin: "Admin", home_member: "Home Member", guest: "Guest" };
  const roleColors = { super_admin: "#7c3aed", admin: "#2563eb", home_member: "#059669", guest: "#d97706" };
  const roleLabel = roleLabels[role] || role.replace(/_/g, " ");
  const roleColor = roleColors[role] || "#6366f1";

  const states = {
    form: {
      icon: `<svg width="52" height="52" viewBox="0 0 52 52" fill="none" xmlns="http://www.w3.org/2000/svg">
        <rect width="52" height="52" rx="16" fill="#f0f4ff"/>
        <path d="M12 18C12 16.9 12.9 16 14 16H38C39.1 16 40 16.9 40 18V34C40 35.1 39.1 36 38 36H14C12.9 36 12 35.1 12 34V18Z" stroke="#6366f1" stroke-width="2" fill="none"/>
        <path d="M12 18L26 27L40 18" stroke="#6366f1" stroke-width="2" stroke-linecap="round"/>
      </svg>`,
      title: "You've been invited",
      subtitle: role ? `Join as <strong style="color:${roleColor}">${roleLabel}</strong>` : "Create your account to get started",
      body: `
        <form id="regForm" onsubmit="handleSubmit(event)" autocomplete="off">
          <input type="hidden" name="invite" value="${token}" />
          <div class="row2">
            <div class="field">
              <label>Full Name</label>
              <div class="input-wrap">
                <svg class="input-icon" viewBox="0 0 20 20" fill="none"><circle cx="10" cy="7" r="3" stroke="#9ca3af" stroke-width="1.5"/><path d="M3 17c0-3.314 3.134-6 7-6s7 2.686 7 6" stroke="#9ca3af" stroke-width="1.5" stroke-linecap="round"/></svg>
                <input type="text" name="name" placeholder="Jane Doe" value="${name}" autocomplete="name" />
              </div>
            </div>
            <div class="field">
              <label>Email Address</label>
              <div class="input-wrap">
                <svg class="input-icon" viewBox="0 0 20 20" fill="none"><rect x="2" y="5" width="16" height="12" rx="2" stroke="#9ca3af" stroke-width="1.5"/><path d="M2 7l8 5 8-5" stroke="#9ca3af" stroke-width="1.5" stroke-linecap="round"/></svg>
                <input type="email" name="email" placeholder="jane@example.com" required autocomplete="email" />
              </div>
            </div>
          </div>
          <div class="row2">
            <div class="field">
              <label>Password</label>
              <div class="input-wrap">
                <svg class="input-icon" viewBox="0 0 20 20" fill="none"><rect x="4" y="9" width="12" height="9" rx="2" stroke="#9ca3af" stroke-width="1.5"/><path d="M7 9V6a3 3 0 016 0v3" stroke="#9ca3af" stroke-width="1.5" stroke-linecap="round"/></svg>
                <input type="password" id="pwdField" name="password" placeholder="Min 8 chars" required autocomplete="new-password" />
                <button type="button" class="eye-btn" onclick="togglePwd('pwdField',this)" tabindex="-1">
                  <svg viewBox="0 0 20 20" fill="none"><path d="M2 10s3-6 8-6 8 6 8 6-3 6-8 6-8-6-8-6z" stroke="currentColor" stroke-width="1.5"/><circle cx="10" cy="10" r="2.5" stroke="currentColor" stroke-width="1.5"/></svg>
                </button>
              </div>
            </div>
            <div class="field">
              <label>Confirm Password</label>
              <div class="input-wrap">
                <svg class="input-icon" viewBox="0 0 20 20" fill="none"><rect x="4" y="9" width="12" height="9" rx="2" stroke="#9ca3af" stroke-width="1.5"/><path d="M7 9V6a3 3 0 016 0v3" stroke="#9ca3af" stroke-width="1.5" stroke-linecap="round"/></svg>
                <input type="password" id="cfmField" name="confirm" placeholder="Repeat password" required autocomplete="new-password" />
                <button type="button" class="eye-btn" onclick="togglePwd('cfmField',this)" tabindex="-1">
                  <svg viewBox="0 0 20 20" fill="none"><path d="M2 10s3-6 8-6 8 6 8 6-3 6-8 6-8-6-8-6z" stroke="currentColor" stroke-width="1.5"/><circle cx="10" cy="10" r="2.5" stroke="currentColor" stroke-width="1.5"/></svg>
                </button>
              </div>
            </div>
          </div>
          <div class="pwd-rules" id="pwdRules">
            <span id="r-len">8+ characters</span>
            <span id="r-upper">Uppercase</span>
            <span id="r-num">Number</span>
            <span id="r-sym">Symbol</span>
          </div>
          <div id="errBox" class="error-box" style="display:none"></div>
          <button type="submit" class="btn-primary" id="submitBtn">
            <span id="btnText">Create Account</span>
            <span id="btnSpinner" style="display:none">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" style="animation:spin 0.8s linear infinite;vertical-align:middle"><circle cx="12" cy="12" r="10" stroke="rgba(255,255,255,0.3)" stroke-width="3"/><path d="M12 2a10 10 0 010 20" stroke="#fff" stroke-width="3" stroke-linecap="round"/></svg>
              Creating account…
            </span>
          </button>
        </form>
        <script>
          const pwd = document.getElementById('pwdField');
          const rules = { 'r-len': v => v.length >= 8, 'r-upper': v => /[A-Z]/.test(v), 'r-num': v => /[0-9]/.test(v), 'r-sym': v => /[^A-Za-z0-9]/.test(v) };
          pwd.addEventListener('input', () => {
            const v = pwd.value;
            Object.entries(rules).forEach(([id, fn]) => {
              const el = document.getElementById(id);
              el.className = fn(v) ? 'ok' : '';
            });
          });
          function togglePwd(id, btn) {
            const f = document.getElementById(id);
            f.type = f.type === 'password' ? 'text' : 'password';
            btn.style.color = f.type === 'text' ? '#6366f1' : '#9ca3af';
          }
          async function handleSubmit(e) {
            e.preventDefault();
            const form = e.target;
            const pass = form.password.value;
            const confirm = form.confirm.value;
            if (pass !== confirm) { showError('Passwords do not match.'); return; }
            const allOk = Object.values(rules).every(fn => fn(pass));
            if (!allOk) { showError('Please meet all password requirements.'); return; }
            document.getElementById('submitBtn').disabled = true;
            document.getElementById('btnText').style.display = 'none';
            document.getElementById('btnSpinner').style.display = 'inline';
            try {
              const res = await fetch('/register', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ invite: form.invite.value, name: form.name.value, email: form.email.value, password: pass })
              });
              const html = await res.text();
              document.open(); document.write(html); document.close();
            } catch(err) {
              showError('Network error. Please try again.');
              document.getElementById('submitBtn').disabled = false;
              document.getElementById('btnText').style.display = 'inline';
              document.getElementById('btnSpinner').style.display = 'none';
            }
          }
          function showError(msg) {
            const el = document.getElementById('errBox');
            el.innerHTML = '⚠️ ' + msg;
            el.style.display = 'block';
          }
        </script>`,
    },
    success: {
      icon: `<svg width="52" height="52" viewBox="0 0 52 52" fill="none"><rect width="52" height="52" rx="16" fill="#ecfdf5"/><circle cx="26" cy="26" r="12" stroke="#10b981" stroke-width="2"/><path d="M20 26l4 4 8-8" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      title: "You're all set!",
      subtitle: "Your account has been created. This invite link is now expired.",
      body: `<p class="info-text">You can now sign in using your email and password.</p>
             <a href="/" class="btn-primary" style="display:block;text-decoration:none;text-align:center;">Sign In →</a>`,
    },
    success_verify: {
      icon: `<svg width="52" height="52" viewBox="0 0 52 52" fill="none"><rect width="52" height="52" rx="16" fill="#ecfdf5"/><circle cx="26" cy="26" r="12" stroke="#10b981" stroke-width="2"/><path d="M20 26l4 4 8-8" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      title: "Check your email",
      subtitle: "Your account has been created, but you need to verify your email.",
      body: `<p class="info-text">We sent a verification link to your email address. Please click it to activate your account.</p>
             <a href="/" class="btn-primary" style="display:block;text-decoration:none;text-align:center;">Go to Login</a>`,
    },
    expired: {
      icon: `<svg width="52" height="52" viewBox="0 0 52 52" fill="none"><rect width="52" height="52" rx="16" fill="#fef3c7"/><circle cx="26" cy="26" r="12" stroke="#f59e0b" stroke-width="2"/><path d="M26 20v7M26 31v1" stroke="#f59e0b" stroke-width="2.5" stroke-linecap="round"/></svg>`,
      title: "Invite Expired",
      subtitle: "This invite link has already been used or is no longer valid.",
      body: `<p class="info-text">Ask your administrator to generate a new invite link for you.</p>`,
    },
    error: {
      icon: `<svg width="52" height="52" viewBox="0 0 52 52" fill="none"><rect width="52" height="52" rx="16" fill="#fef2f2"/><circle cx="26" cy="26" r="12" stroke="#ef4444" stroke-width="2"/><path d="M22 22l8 8M30 22l-8 8" stroke="#ef4444" stroke-width="2.5" stroke-linecap="round"/></svg>`,
      title: "Something went wrong",
      subtitle: errorMsg || "An unexpected error occurred.",
      body: `<p class="info-text">Please go back and try again.</p>
             <button onclick="history.back()" class="btn-primary">← Go Back</button>`,
    },
  };

  const s = states[state] || states.error;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${state === "form" ? "Create Account — LootOps" : s.title + " — LootOps"}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link href="https://fonts.googleapis.com/css2?family=Inter:ital,opsz,wght@0,14..32,300..900;1,14..32,300..900&display=swap" rel="stylesheet" />
  <style>
    @keyframes fadeUp { from { opacity:0; transform:translateY(16px); } to { opacity:1; transform:translateY(0); } }
    @keyframes spin { to { transform:rotate(360deg); } }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      min-height: 100vh;
      font-family: "Inter", system-ui, -apple-system, sans-serif;
      background: #f8fafc;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    /* Subtle grid background */
    body::before {
      content: "";
      position: fixed;
      inset: 0;
      background-image: radial-gradient(circle at 1px 1px, #e2e8f0 1px, transparent 0);
      background-size: 28px 28px;
      pointer-events: none;
      z-index: 0;
    }
    .card {
      position: relative;
      z-index: 1;
      width: 100%;
      max-width: 520px;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 20px;
      padding: 44px 40px 36px;
      box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05), 0 10px 40px -10px rgba(0,0,0,0.1);
      animation: fadeUp 0.4s cubic-bezier(.22,.61,.36,1) both;
    }
    .logo {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 28px;
    }
    .logo-mark {
      width: 32px; height: 32px;
      background: linear-gradient(135deg, #6366f1, #8b5cf6);
      border-radius: 8px;
      display: flex; align-items: center; justify-content: center;
    }
    .logo-mark svg { width: 18px; height: 18px; }
    .logo-name { font-weight: 700; font-size: 17px; color: #0f172a; letter-spacing: -0.3px; }
    .divider { height: 1px; background: #f1f5f9; margin-bottom: 28px; }
    .icon-wrap { margin-bottom: 20px; }
    .icon-wrap svg, .icon-wrap img { display: block; }
    h1 {
      color: #0f172a;
      font-size: 22px;
      font-weight: 700;
      margin-bottom: 6px;
      letter-spacing: -0.4px;
    }
    .subtitle {
      color: #64748b;
      font-size: 14px;
      margin-bottom: 24px;
      line-height: 1.6;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: ${roleColor}14;
      border: 1px solid ${roleColor}33;
      color: ${roleColor};
      font-size: 12px;
      font-weight: 600;
      padding: 5px 12px;
      border-radius: 999px;
      margin-bottom: 24px;
    }
    .row2 {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
    }
    .field { margin-bottom: 14px; }
    .field label {
      display: block;
      color: #374151;
      font-size: 13px;
      font-weight: 500;
      margin-bottom: 5px;
    }
    .input-wrap {
      position: relative;
      display: flex;
      align-items: center;
    }
    .input-icon {
      position: absolute;
      left: 12px;
      width: 16px; height: 16px;
      pointer-events: none;
      flex-shrink: 0;
    }
    .input-wrap input {
      width: 100%;
      padding: 10px 36px 10px 36px;
      background: #f8fafc;
      border: 1.5px solid #e2e8f0;
      border-radius: 10px;
      color: #0f172a;
      font-size: 13.5px;
      font-family: inherit;
      outline: none;
      transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
    }
    .input-wrap input::placeholder { color: #cbd5e1; }
    .input-wrap input:focus {
      border-color: #6366f1;
      background: #fafbff;
      box-shadow: 0 0 0 3px rgba(99,102,241,0.08);
    }
    .eye-btn {
      position: absolute;
      right: 10px;
      background: none;
      border: none;
      cursor: pointer;
      color: #9ca3af;
      padding: 4px;
      display: flex;
      align-items: center;
      border-radius: 4px;
      transition: color 0.15s;
    }
    .eye-btn svg { width: 16px; height: 16px; }
    .eye-btn:hover { color: #6366f1; }
    .pwd-rules {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
      margin-bottom: 16px;
      margin-top: -4px;
    }
    .pwd-rules span {
      font-size: 11px;
      font-weight: 500;
      padding: 3px 9px;
      border-radius: 999px;
      background: #f1f5f9;
      color: #94a3b8;
      border: 1px solid #e2e8f0;
      transition: all 0.2s;
    }
    .pwd-rules span.ok {
      background: #ecfdf5;
      color: #10b981;
      border-color: #a7f3d0;
    }
    .btn-primary {
      width: 100%;
      margin-top: 4px;
      padding: 12px;
      background: linear-gradient(135deg, #6366f1 0%, #4f46e5 100%);
      color: #fff;
      border: none;
      border-radius: 10px;
      font-size: 14.5px;
      font-weight: 600;
      font-family: inherit;
      cursor: pointer;
      transition: opacity 0.15s, transform 0.1s, box-shadow 0.15s;
      box-shadow: 0 2px 8px rgba(99,102,241,0.35), 0 1px 2px rgba(99,102,241,0.2);
      letter-spacing: 0.1px;
    }
    .btn-primary:hover { opacity: 0.92; transform: translateY(-1px); box-shadow: 0 4px 14px rgba(99,102,241,0.4); }
    .btn-primary:active { transform: translateY(0); box-shadow: 0 1px 4px rgba(99,102,241,0.3); }
    .btn-primary:disabled { opacity: 0.65; cursor: not-allowed; transform: none; }
    .error-box {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #dc2626;
      border-radius: 8px;
      padding: 10px 14px;
      font-size: 13px;
      margin-bottom: 12px;
      line-height: 1.5;
    }
    .info-text {
      color: #64748b;
      font-size: 14px;
      line-height: 1.7;
      margin-bottom: 20px;
    }
    .footer {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      margin-top: 24px;
      padding-top: 20px;
      border-top: 1px solid #f1f5f9;
      color: #94a3b8;
      font-size: 12px;
    }
    .footer-dot { width: 3px; height: 3px; border-radius: 50%; background: #cbd5e1; }
    @media (max-width: 480px) {
      .card { padding: 32px 24px 28px; }
      .row2 { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">
      <div class="logo-mark">
        <svg viewBox="0 0 18 18" fill="none"><rect x="2" y="2" width="6" height="6" rx="1.5" fill="white"/><rect x="10" y="2" width="6" height="6" rx="1.5" fill="white" opacity="0.7"/><rect x="2" y="10" width="6" height="6" rx="1.5" fill="white" opacity="0.7"/><rect x="10" y="10" width="6" height="6" rx="1.5" fill="white" opacity="0.4"/></svg>
      </div>
      <span class="logo-name">LootOps Storage</span>
    </div>
    <div class="divider"></div>
    <div class="icon-wrap">${s.icon}</div>
    <h1>${s.title}</h1>
    <p class="subtitle">${s.subtitle}</p>
    ${role && state === "form" ? `<div class="badge">🏷️ ${roleLabel}</div>` : ""}
    ${s.body}
    <div class="footer">
      <span>Secured by LootOps</span>
      <div class="footer-dot"></div>
      <span>One-time invite link</span>
      <div class="footer-dot"></div>
      <span>Private & Encrypted</span>
    </div>
  </div>
</body>
</html>`;
}


// GET /register?invite=TOKEN
app.get("/register", (req, res) => {
  const { invite } = req.query;
  if (!invite) {
    return res.status(400).send(buildRegisterPage({ state: "expired" }));
  }
  const db = readDb();
  const inviteData = db.invites && db.invites[invite];
  if (!inviteData) {
    return res.status(410).send(buildRegisterPage({ state: "expired" }));
  }
  res.send(buildRegisterPage({ state: "form", token: invite, role: inviteData.role }));
});

// POST /register  (AJAX form submission — returns full HTML response)
app.post("/register", async (req, res) => {
  const { invite, email, password, name } = req.body;
  if (!invite || !email || !password) {
    return res.status(400).send(buildRegisterPage({ state: "form", token: invite || "", errorMsg: "Email and password are required.", name: name || "" }));
  }

  // Validate invite token
  const db = readDb();
  const inviteData = db.invites && db.invites[invite];
  if (!inviteData) {
    return res.status(410).send(buildRegisterPage({ state: "expired" }));
  }

  // Password strength
  if (password.length < 8 || !/[A-Z]/.test(password) || !/[0-9]/.test(password) || !/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password)) {
    return res.status(400).send(buildRegisterPage({
      state: "form", token: invite, role: inviteData.role, name: name || "",
      errorMsg: "Password must be at least 8 characters with 1 uppercase letter, 1 number, and 1 special character."
    }));
  }

  // Check email already registered
  if (Object.values(db.users || {}).some(u => u.email === email)) {
    return res.status(409).send(buildRegisterPage({
      state: "form", token: invite, role: inviteData.role, name: name || "",
      errorMsg: "An account with this email already exists."
    }));
  }

  try {
    const uid = uuidv4();
    const passwordHash = await bcrypt.hash(password, 12);
    const assignedRole = inviteData.role || "guest";

    const defaultPermissions = {
      super_admin: { canUpload: true, canDelete: true, canShare: true, canDownload: true },
      admin:       { canUpload: true, canDelete: true, canShare: true, canDownload: true },
      home_member: { canUpload: true, canDelete: false, canShare: false, canDownload: true },
      guest:       { canUpload: false, canDelete: false, canShare: false, canDownload: true }
    };

    const verificationToken = crypto.randomBytes(32).toString('hex');
    const updatedDb = readDb();
    // Store full user record (with passwordHash for local auth)
    updatedDb.users[uid] = {
      uid,
      email,
      name: name || "",
      avatar: "",
      role: assignedRole,
      passwordHash,
      permissions: defaultPermissions[assignedRole] || defaultPermissions.guest,
      createdAt: new Date().toISOString(),
      lastLogin: null,
      metadata: {},
      emailVerified: false,
      verificationToken,
    };
    // Expire (consume) the invite token
    delete updatedDb.invites[invite];
    writeDb(updatedDb);

    logEvent("USER_REGISTERED", { email, role: assignedRole, via: "invite-page" });

    if (transporter) {
      try {
        const verifyLink = `${process.env.SERVER_BASE_URL || "http://localhost:5000"}/verify-email?token=${verificationToken}`;
        await transporter.sendMail({
          from: process.env.SMTP_FROM || process.env.SMTP_USER,
          to: email,
          subject: "Verify your email address",
          html: `
            <div style="font-family: sans-serif; padding: 40px 20px; background: #f8fafc; text-align: center;">
              <div style="max-width: 560px; margin: 0 auto; background: #fff; border-radius: 16px; padding: 40px; box-shadow: 0 4px 12px rgba(0,0,0,0.08);">
                <h2 style="color: #4f46e5; margin-top: 0;">Verify Your Email</h2>
                <p style="color: #64748b;">Hi${name ? " " + name : ""},<br/>Click the button below to verify your email address and activate your account.</p>
                <a href="${verifyLink}" style="display:inline-block;background:#4f46e5;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600;margin-top:16px;">Verify Email</a>
                <p style="color:#94a3b8;font-size:13px;margin-top:24px;">If you didn't create an account, you can safely ignore this email.</p>
              </div>
            </div>`,
        });
      } catch (err) {
        console.error("Failed to send verification email:", err);
      }
    }

    res.send(buildRegisterPage({ state: "success_verify" }));
  } catch (err) {
    console.error("[/register POST] Error:", err);
    res.status(500).send(buildRegisterPage({ state: "error", errorMsg: err.message || "Registration failed." }));
  }
});

// POST /auth/register — Create new user account (requires invite token if not initial super_admin)
app.post("/auth/register", async (req, res) => {
  const { email, password, name, metadata, inviteToken } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }
  const cleanEmail = String(email).trim().toLowerCase();
  
  if (password.length < 8 || !/[A-Z]/.test(password) || !/[0-9]/.test(password) || !/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password)) {
    return res.status(400).json({ error: "Password must be at least 8 characters long, and contain at least one uppercase letter, one number, and one special character." });
  }

  let assignedRole = "super_admin";
  const dbData = readDb();
  const existingUsersCount = Object.keys(dbData.users || {}).length;
  
  if (existingUsersCount > 0) {
    if (!inviteToken) {
      return res.status(403).json({ error: "An invite token is required to register on this server." });
    }
    const invite = dbData.invites?.[inviteToken];
    if (!invite) {
      return res.status(403).json({ error: "Invalid or expired invite token." });
    }
    assignedRole = invite.role || "guest";
  }

  try {
    const isAutoVerified = process.env.SMTP_ENABLED !== "true" || assignedRole === "super_admin" || !transporter;
    const userRecord = {
      uid: uuidv4(),
      email: cleanEmail,
      passwordHash: await bcrypt.hash(password, 12),
      displayName: name ? String(name).trim() : "",
      emailVerified: isAutoVerified,
    };
    
    const dbUsers = readDb();
    if (!dbUsers.users) dbUsers.users = {};
    if (dbUsers.users[userRecord.uid]) throw new Error("auth/email-already-exists");
    
    // Check if email already exists
    if (Object.values(dbUsers.users).some(u => u && u.email && u.email.trim().toLowerCase() === cleanEmail)) {
      const err = new Error("auth/email-already-exists");
      err.code = "auth/email-already-exists";
      throw err;
    }

    // Store role and default permissions in local db.json
    const defaultPermissions = {
      super_admin: { canUpload: true, canDelete: true, canShare: true, canDownload: true },
      admin: { canUpload: true, canDelete: true, canShare: true, canDownload: true },
      home_member: { canUpload: true, canDelete: false, canShare: false, canDownload: true },
      guest: { canUpload: false, canDelete: false, canShare: false, canDownload: true }
    };

    const verificationToken = crypto.randomBytes(32).toString('hex');
    const updatedDb = readDb();
    updatedDb.users[userRecord.uid] = {
      uid: userRecord.uid,
      email: cleanEmail,
      name: userRecord.displayName,
      avatar: "",
      role: assignedRole,
      passwordHash: userRecord.passwordHash,
      permissions: defaultPermissions[assignedRole] || defaultPermissions.guest,
      createdAt: new Date().toISOString(),
      lastLogin: null,
      metadata: metadata || {},
      emailVerified: isAutoVerified,
      verificationToken: isAutoVerified ? undefined : verificationToken,
    };
    
    if (inviteToken && updatedDb.invites?.[inviteToken]) {
      delete updatedDb.invites[inviteToken]; // Consume the one-time token
    }
    writeDb(updatedDb);

    // Send email verification if needed
    if (!isAutoVerified && transporter) {
      try {
        const verifyLink = `${process.env.SERVER_BASE_URL || "http://localhost:5000"}/verify-email?token=${verificationToken}`;
        await transporter.sendMail({
          from: process.env.SMTP_FROM || process.env.SMTP_USER,
          to: cleanEmail,
          subject: "Verify your email address",
          html: `
            <div style="font-family: sans-serif; padding: 40px 20px; background: #f8fafc; text-align: center;">
              <div style="max-width: 560px; margin: 0 auto; background: #fff; border-radius: 16px; padding: 40px; box-shadow: 0 4px 12px rgba(0,0,0,0.08);">
                <h2 style="color: #4f46e5; margin-top: 0;">Verify Your Email</h2>
                <p style="color: #64748b;">Hi${name ? " " + name : ""},<br/>Click the button below to verify your email address and activate your account.</p>
                <a href="${verifyLink}" style="display:inline-block;background:#4f46e5;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600;margin-top:16px;">Verify Email</a>
                <p style="color:#94a3b8;font-size:13px;margin-top:24px;">If you didn't create an account, you can safely ignore this email.</p>
              </div>
            </div>`,
        });
      } catch (_) { /* Non-fatal: verification email might fail */ }
    }

    res.status(201).json({
      success: true,
      uid: userRecord.uid,
      email: userRecord.email,
      emailVerified: isAutoVerified,
      message: isAutoVerified ? "Account created successfully!" : "Account created. Check your email to verify your address.",
    });
  } catch (err) {
    if (err.code === "auth/email-already-exists" || err.message === "auth/email-already-exists") {
      return res.status(409).json({ error: "An account with this email already exists." });
    }
    console.error("Register error:", err);
    res.status(500).json({ error: err.message || "Registration failed" });
  }
});

// GET /verify-email - Endpoint to verify email from email link
app.get("/verify-email", (req, res) => {
  const token = req.query.token;
  if (!token) {
    return res.status(400).send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Invalid Link</title>
        <style>
          body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif; background: #f8fafc; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; color: #334155; }
          .container { background: white; padding: 40px; border-radius: 16px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05), 0 2px 4px -1px rgba(0, 0, 0, 0.03); text-align: center; max-width: 400px; width: 100%; border: 1px solid #e2e8f0; }
          .icon { width: 64px; height: 64px; background: #fee2e2; color: #ef4444; border-radius: 50%; display: flex; justify-content: center; align-items: center; margin: 0 auto 24px; font-size: 32px; }
          h2 { color: #0f172a; margin: 0 0 12px; font-size: 24px; }
          p { margin: 0 0 32px; font-size: 16px; color: #64748b; line-height: 1.5; }
          a { display: inline-block; background: #f1f5f9; color: #475569; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; width: 100%; box-sizing: border-box; transition: background 0.2s; }
          a:hover { background: #e2e8f0; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="icon">!</div>
          <h2>Missing Token</h2>
          <p>No verification token was provided in the link.</p>
          <a href="/">Return to Home</a>
        </div>
      </body>
      </html>
    `);
  }

  const db = readDb();
  let foundEmail = null;

  for (const [email, user] of Object.entries(db.users || {})) {
    if (user.verificationToken === token) {
      foundEmail = email;
      break;
    }
  }

  if (foundEmail) {
    db.users[foundEmail].emailVerified = true;
    delete db.users[foundEmail].verificationToken;
    writeDb(db);
    return res.send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Email Verified</title>
        <style>
          body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif; background: #f8fafc; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; color: #334155; }
          .container { background: white; padding: 40px; border-radius: 16px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05), 0 2px 4px -1px rgba(0, 0, 0, 0.03); text-align: center; max-width: 400px; width: 100%; border: 1px solid #e2e8f0; }
          .icon { width: 64px; height: 64px; background: #d1fae5; color: #10b981; border-radius: 50%; display: flex; justify-content: center; align-items: center; margin: 0 auto 24px; font-size: 32px; }
          h2 { color: #0f172a; margin: 0 0 12px; font-size: 24px; }
          p { margin: 0 0 32px; font-size: 16px; color: #64748b; line-height: 1.5; }
          a { display: inline-block; background: #4f46e5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; width: 100%; box-sizing: border-box; transition: background 0.2s; }
          a:hover { background: #4338ca; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="icon">✓</div>
          <h2>Email Verified!</h2>
          <p>Your email has been successfully verified. Your account is now fully active.</p>
          <a href="/">Go to Login</a>
        </div>
      </body>
      </html>
    `);
  } else {
    return res.status(400).send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Invalid Link</title>
        <style>
          body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif; background: #f8fafc; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; color: #334155; }
          .container { background: white; padding: 40px; border-radius: 16px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05), 0 2px 4px -1px rgba(0, 0, 0, 0.03); text-align: center; max-width: 400px; width: 100%; border: 1px solid #e2e8f0; }
          .icon { width: 64px; height: 64px; background: #fee2e2; color: #ef4444; border-radius: 50%; display: flex; justify-content: center; align-items: center; margin: 0 auto 24px; font-size: 32px; }
          h2 { color: #0f172a; margin: 0 0 12px; font-size: 24px; }
          p { margin: 0 0 32px; font-size: 16px; color: #64748b; line-height: 1.5; }
          a { display: inline-block; background: #f1f5f9; color: #475569; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; width: 100%; box-sizing: border-box; transition: background 0.2s; }
          a:hover { background: #e2e8f0; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="icon">!</div>
          <h2>Invalid Link</h2>
          <p>This verification link is invalid or has already been used.</p>
          <a href="/">Return to Home</a>
        </div>
      </body>
      </html>
    `);
  }
});

// Helper to safely find a user in dbData regardless of whether keys are UIDs or emails
function findUserRecord(dbUsers, identifier) {
  if (!dbUsers || !identifier) return { user: null, key: null };
  const cleanId = String(identifier).trim().toLowerCase();
  
  // Direct key lookup
  if (dbUsers[identifier]) return { user: dbUsers[identifier], key: identifier };
  
  for (const [key, user] of Object.entries(dbUsers)) {
    if (!user) continue;
    if (key.toLowerCase() === cleanId) return { user, key };
    if (user.uid && user.uid.toLowerCase() === cleanId) return { user, key };
    if (user.email && user.email.trim().toLowerCase() === cleanId) return { user, key };
    if (user.name && user.name.trim().toLowerCase() === cleanId) return { user, key };
  }
  return { user: null, key: null };
}

function validatePasswordComplexity(pwd) {
  if (!pwd || typeof pwd !== "string") {
    return { valid: false, error: "Password is required." };
  }
  if (pwd.length < 8) {
    return { valid: false, error: "Password must be at least 8 characters long." };
  }
  if (!/[A-Z]/.test(pwd)) {
    return { valid: false, error: "Password must contain at least one uppercase letter." };
  }
  if (!/[0-9]/.test(pwd)) {
    return { valid: false, error: "Password must contain at least one number." };
  }
  if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(pwd)) {
    return { valid: false, error: "Password must contain at least one special character." };
  }
  return { valid: true };
}

// POST /auth/login — Sign in with email/username + password, returns idToken and profile
app.post("/auth/login", async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }

  try {
    const dbData = readDb();
    const { user, key: userKey } = findUserRecord(dbData.users, email);
    
    if (!user || !userKey) {
      return res.status(401).json({ error: "No account found with this email or username." });
    }
    
    const uid = user.uid || userKey;
    
    // Check lockout
    if (user.lockedUntil && Date.now() < user.lockedUntil) {
      const remainingMinutes = Math.ceil((user.lockedUntil - Date.now()) / 60000);
      return res.status(403).json({ 
        error: `Account locked due to multiple failed login attempts. Please try again in ${remainingMinutes} minute${remainingMinutes > 1 ? 's' : ''}.`,
        locked: true,
        remainingMinutes
      });
    }
    
    if (user.suspended) {
      return res.status(403).json({ error: "Your account has been suspended. Please contact the administrator." });
    }

    // Email verification check
    if (user.emailVerified === false) {
      // If SMTP is not enabled on this server, auto-verify user to avoid lockouts
      if (!transporter && process.env.SMTP_ENABLED !== "true") {
        dbData.users[userKey].emailVerified = true;
        writeDb(dbData);
      } else {
        return res.status(403).json({ 
          error: "Please verify your email address before logging in.",
          requiresVerification: true,
          email: user.email 
        });
      }
    }

    if (!user.passwordHash) {
      return res.status(401).json({
        error: "No password set for this account yet. Please use 'Forgot password' to set a new password."
      });
    }

    const isValid = await bcrypt.compare(password, user.passwordHash || "");
    if (!isValid) {
       // Increment failed logins
       dbData.users[userKey].failedLogins = (dbData.users[userKey].failedLogins || 0) + 1;
       const remainingAttempts = Math.max(0, 5 - dbData.users[userKey].failedLogins);
       
       if (dbData.users[userKey].failedLogins >= 5) {
         dbData.users[userKey].lockedUntil = Date.now() + 15 * 60 * 1000; // 15 mins
         writeDb(dbData);
         return res.status(403).json({ 
           error: "Too many failed attempts. Account locked for 15 minutes.",
           locked: true,
           remainingMinutes: 15
         });
       }
       
       writeDb(dbData);
       return res.status(401).json({ 
         error: remainingAttempts > 0 
           ? `Incorrect password. ${remainingAttempts} attempt${remainingAttempts > 1 ? 's' : ''} remaining before temporary lockout.`
           : "Incorrect password."
       });
    }
    
    // Update lastLogin in DB and reset lockout counter
    try {
      if (dbData.users[userKey]) {
        dbData.users[userKey].lastLogin = new Date().toISOString();
        dbData.users[userKey].failedLogins = 0;
        dbData.users[userKey].lockedUntil = null;
        writeDb(dbData);
      }
    } catch (_) {}

    const defaultPermissions = {
      super_admin: { canUpload: true, canDelete: true, canShare: true, canDownload: true },
      admin: { canUpload: true, canDelete: true, canShare: true, canDownload: true },
      home_member: { canUpload: true, canDelete: false, canShare: false, canDownload: true },
      guest: { canUpload: false, canDelete: false, canShare: false, canDownload: true }
    };

    const userRole = user.role || "admin";
    const userPermissions = {
      ...(defaultPermissions[userRole] || defaultPermissions.guest),
      ...(user.permissions || {})
    };

    const tokenVersion = dbData.users[userKey].tokenVersion || 0;
    const idToken = jwt.sign(
      { uid, email: user.email, name: user.name || user.displayName, role: userRole, tokenVersion }, 
      process.env.JWT_SECRET || "default_secret", 
      { expiresIn: "30d" }
    );
    const expiresIn = 86400 * 30; // 30 days

    // Construct enriched safe profile
    const profile = {
      uid,
      email: user.email,
      name: user.name || user.displayName || "",
      avatar: user.avatar || "",
      role: userRole,
      permissions: userPermissions,
      storageQuotaBytes: user.storageQuotaBytes || null,
      createdAt: user.createdAt || null,
      lastLogin: dbData.users[userKey].lastLogin
    };

    res.json({ success: true, token: idToken, expiresIn, uid, profile });
  } catch (err) {
    console.error("Login error:", err?.response?.data || err.message);
    res.status(500).json({ error: err.message || "An unexpected error occurred during login." });
  }
});

// POST /auth/forgot-password — Send a password reset email
app.post("/auth/forgot-password", async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: "email is required" });
  try {
    const dbData = readDb();
    const uid = Object.keys(dbData.users || {}).find(k => dbData.users[k].email === email);
    if (!uid) {
       return res.json({ success: true, message: "If an account exists, a password reset email has been sent." });
    }
    
    const crypto = require("crypto");
    const token = crypto.randomBytes(32).toString('hex');
    dbData.users[uid].resetToken = token;
    dbData.users[uid].resetTokenExpiry = Date.now() + 3600000;
    writeDb(dbData);
    
    const backendUrl = process.env.SERVER_BASE_URL || (req.protocol + "://" + req.get("host"));
    const resetLink = `${backendUrl}/reset-password?token=${token}`;
    
    if (transporter) {
      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: email,
        subject: "Reset your password",
        html: `
          <div style="font-family: sans-serif; padding: 40px 20px; background: #f8fafc; text-align: center;">
            <div style="max-width: 560px; margin: 0 auto; background: #fff; border-radius: 16px; padding: 40px; box-shadow: 0 4px 12px rgba(0,0,0,0.08);">
              <h2 style="color: #ef4444; margin-top: 0;">Reset Your Password</h2>
              <p style="color: #64748b;">We received a request to reset your password. Click the button below to choose a new one.</p>
              <a href="${resetLink}" style="display:inline-block;background:#ef4444;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600;margin-top:16px;">Reset Password</a>
              <p style="color:#94a3b8;font-size:13px;margin-top:24px;">If you didn't request this, you can safely ignore this email.</p>
            </div>
          </div>`,
      });
    } else {
      console.log("Mock Email Reset Link:", resetLink);
    }
    res.json({ success: true, message: "If an account exists, a password reset email has been sent." });
  } catch (err) {
    console.error("Forgot password error:", err);
    res.status(500).json({ error: "Failed to send password reset email." });
  }
});
// GET /reset-password — Serve the standalone reset password HTML page
app.get("/reset-password", (req, res) => {
  const token = req.query.token;
  if (!token) return res.status(400).send("Invalid or missing reset token.");
  
  const dbData = readDb();
  let isValid = false;
  
  for (const uid in dbData.users) {
    const user = dbData.users[uid];
    if (user.resetToken === token && Date.now() <= user.resetTokenExpiry) {
      isValid = true;
      break;
    }
  }

  if (!isValid) {
    return res.status(400).send(`
      <!DOCTYPE html>
      <html>
      <head><title>Link Expired</title>
      <style>
        body { font-family: -apple-system, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; background: #f8fafc; margin: 0; }
        .card { background: white; padding: 40px; border-radius: 16px; box-shadow: 0 4px 12px rgba(0,0,0,0.1); text-align: center; max-width: 400px; }
        h2 { color: #dc2626; margin-top: 0; }
        p { color: #64748b; }
      </style>
      </head>
      <body>
        <div class="card">
          <h2>Link Expired</h2>
          <p>This password reset link has already been used or has expired. Please request a new one.</p>
        </div>
      </body>
      </html>
    `);
  }
  
  const html = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Reset Password</title>
      <style>
        body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background: linear-gradient(to bottom right, #f1f5f9, #eef2ff, #faf5ff); display: flex; align-items: center; justify-content: center; min-height: 100vh; }
        .card { background: white; padding: 40px; border-radius: 24px; box-shadow: 0 20px 40px -10px rgba(0,0,0,0.1); border: 1px solid #e2e8f0; width: 100%; max-width: 400px; box-sizing: border-box; }
        .icon { background: #eef2ff; color: #4f46e5; width: 48px; height: 48px; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 16px; }
        .icon svg { width: 24px; height: 24px; }
        h1 { margin: 0 0 8px; font-size: 24px; font-weight: 700; color: #0f172a; text-align: center; }
        p.subtitle { margin: 0 0 32px; color: #64748b; text-align: center; font-size: 14px; }
        .form-group { margin-bottom: 16px; }
        label { display: block; font-size: 12px; font-weight: 600; color: #475569; margin-bottom: 6px; }
        input { width: 100%; padding: 12px 16px; border: 1px solid #e2e8f0; border-radius: 12px; background: #f8fafc; font-size: 14px; color: #0f172a; box-sizing: border-box; outline: none; transition: all 0.2s; }
        input:focus { border-color: #6366f1; box-shadow: 0 0 0 3px rgba(99,102,241,0.2); }
        button { width: 100%; padding: 14px; background: linear-gradient(to right, #4f46e5, #9333ea); color: white; border: none; border-radius: 12px; font-weight: 700; font-size: 14px; cursor: pointer; margin-top: 8px; transition: opacity 0.2s; }
        button:hover { opacity: 0.9; }
        button:disabled { opacity: 0.5; cursor: not-allowed; }
        .alert { padding: 12px 16px; border-radius: 12px; font-size: 14px; margin-bottom: 24px; display: none; }
        .alert.error { background: #fef2f2; border: 1px solid #fee2e2; color: #dc2626; display: block; }
        .alert.success { background: #ecfdf5; border: 1px solid #d1fae5; color: #059669; display: block; text-align: center; }
      </style>
    </head>
    <body>
      <div class="card" id="card">
        <div class="icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
        </div>
        <h1 id="title">Choose a new password</h1>
        <p class="subtitle" id="subtitle">Enter your new password below.</p>
        
        <div id="alertBox" class="alert"></div>
        
        <form id="resetForm">
          <div class="form-group">
            <label>New Password</label>
            <input type="password" id="password" required placeholder="••••••••">
          </div>
          <div class="form-group">
            <label>Confirm Password</label>
            <input type="password" id="confirmPassword" required placeholder="••••••••">
          </div>
          <button type="submit" id="submitBtn">Reset Password</button>
        </form>
      </div>

      <script>
        const form = document.getElementById('resetForm');
        const alertBox = document.getElementById('alertBox');
        const submitBtn = document.getElementById('submitBtn');
        const token = "${token}";

        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const p1 = document.getElementById('password').value;
          const p2 = document.getElementById('confirmPassword').value;
          
          if (p1 !== p2) {
            alertBox.className = 'alert error';
            alertBox.innerText = 'Passwords do not match.';
            return;
          }
          if (p1.length < 6) {
            alertBox.className = 'alert error';
            alertBox.innerText = 'Password must be at least 6 characters.';
            return;
          }
          
          alertBox.style.display = 'none';
          submitBtn.disabled = true;
          submitBtn.innerText = 'Resetting...';
          
          try {
            const res = await fetch('/auth/reset-password', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token, newPassword: p1 })
            });
            const data = await res.json();
            
            if (!res.ok) throw new Error(data.error || 'Failed to reset');
            
            form.style.display = 'none';
            document.getElementById('title').innerText = 'Success!';
            document.getElementById('subtitle').innerText = 'Your password has been reset.';
            alertBox.className = 'alert success';
            alertBox.innerHTML = 'You can now close this tab and sign in.';
            
          } catch (err) {
            alertBox.className = 'alert error';
            alertBox.innerText = err.message;
            submitBtn.disabled = false;
            submitBtn.innerText = 'Reset Password';
          }
        });
      </script>
    </body>
    </html>
  `;
  res.send(html);
});

// POST /auth/reset-password — Complete password reset
app.post("/auth/reset-password", async (req, res) => {
  const { token, newPassword } = req.body;
  if (!token || !newPassword) return res.status(400).json({ error: "Token and new password are required" });
  
  const complexity = validatePasswordComplexity(newPassword);
  if (!complexity.valid) {
    return res.status(400).json({ error: complexity.error });
  }
  
  try {
    const dbData = readDb();
    let targetUid = null;
    
    for (const uid in dbData.users) {
      const user = dbData.users[uid];
      if (user.resetToken === token) {
        if (Date.now() > user.resetTokenExpiry) {
           return res.status(400).json({ error: "Reset token has expired. Please request a new one." });
        }
        targetUid = uid;
        break;
      }
    }
    
    if (!targetUid) return res.status(400).json({ error: "Invalid or expired reset token." });
    
    dbData.users[targetUid].passwordHash = await bcrypt.hash(newPassword, 12);
    dbData.users[targetUid].tokenVersion = (dbData.users[targetUid].tokenVersion || 0) + 1; // Global Logout
    dbData.users[targetUid].failedLogins = 0;
    dbData.users[targetUid].lockedUntil = null;
    delete dbData.users[targetUid].resetToken;
    delete dbData.users[targetUid].resetTokenExpiry;
    
    writeDb(dbData);
    res.json({ success: true, message: "Password has been successfully reset." });
  } catch (err) {
    console.error("Reset password error:", err);
    res.status(500).json({ error: "Failed to reset password." });
  }
});

// POST /auth/resend-verification — Public endpoint to request a new email verification link
app.post("/auth/resend-verification", async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: "Email is required" });

  try {
    const dbData = readDb();
    const { user, key: userKey } = findUserRecord(dbData.users, email);

    if (!user || !userKey) {
      // Return success to avoid email enumeration
      return res.json({ success: true, message: "If your email is registered, a verification link has been sent." });
    }

    if (user.emailVerified) {
      return res.json({ success: true, message: "This account has already been verified. You can sign in now." });
    }

    // Auto-verify if SMTP is disabled
    if (!transporter && process.env.SMTP_ENABLED !== "true") {
      dbData.users[userKey].emailVerified = true;
      writeDb(dbData);
      return res.json({ success: true, message: "Account automatically verified. You can sign in now." });
    }

    const verificationToken = crypto.randomBytes(32).toString('hex');
    dbData.users[userKey].verificationToken = verificationToken;
    writeDb(dbData);

    const backendUrl = process.env.SERVER_BASE_URL || (req.protocol + "://" + req.get("host"));
    const verifyLink = `${backendUrl}/verify-email?token=${verificationToken}`;

    if (transporter) {
      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: user.email,
        subject: "Verify your email address",
        html: `
          <div style="font-family: sans-serif; padding: 40px 20px; background: #f8fafc; text-align: center;">
            <div style="max-width: 560px; margin: 0 auto; background: #fff; border-radius: 16px; padding: 40px; box-shadow: 0 4px 12px rgba(0,0,0,0.08);">
              <h2 style="color: #4f46e5; margin-top: 0;">Verify Your Email</h2>
              <p style="color: #64748b;">Click the button below to verify your email address and activate your account.</p>
              <a href="${verifyLink}" style="display:inline-block;background:#4f46e5;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600;margin-top:16px;">Verify Email</a>
              <p style="color:#94a3b8;font-size:13px;margin-top:24px;">If you didn't request this, you can safely ignore this email.</p>
            </div>
          </div>`,
      });
    }

    res.json({ success: true, message: "Verification email sent. Please check your inbox." });
  } catch (err) {
    console.error("Resend verification error:", err);
    res.status(500).json({ error: "Failed to send verification email." });
  }
});

// POST /auth/verify-email — Authenticated endpoint to resend verification link
app.post("/auth/verify-email", requireUserAuth, async (req, res) => {
  try {
    const dbData = readDb();
    const { user, key: userKey } = findUserRecord(dbData.users, req.user.email);
    if (!user) return res.status(404).json({ error: "User not found" });

    const verificationToken = crypto.randomBytes(32).toString('hex');
    dbData.users[userKey].verificationToken = verificationToken;
    writeDb(dbData);

    const backendUrl = process.env.SERVER_BASE_URL || (req.protocol + "://" + req.get("host"));
    const verifyLink = `${backendUrl}/verify-email?token=${verificationToken}`;

    if (transporter) {
      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: req.user.email,
        subject: "Verify your email address",
        html: `<div style="font-family:sans-serif;padding:40px 20px;background:#f8fafc;text-align:center;"><div style="max-width:560px;margin:0 auto;background:#fff;border-radius:16px;padding:40px;"><h2 style="color:#4f46e5;margin-top:0;">Verify Your Email</h2><p style="color:#64748b;">Click below to verify your email address.</p><a href="${verifyLink}" style="display:inline-block;background:#4f46e5;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600;margin-top:16px;">Verify Email</a></div></div>`,
      });
    }
    res.json({ success: true, message: "Verification email sent." });
  } catch (err) {
    res.status(500).json({ error: "Failed to send verification email." });
  }
});

// GET /auth/me — Get the current user's profile
app.get("/auth/me", requireUserAuth, async (req, res) => {
  try {
    const dbData = readDb();
    const { user, key: userKey } = findUserRecord(dbData.users, req.user.uid || req.user.email);
    
    if (user && userKey) {
      const defaultPermissions = {
        super_admin: { canUpload: true, canDelete: true, canShare: true, canDownload: true },
        admin: { canUpload: true, canDelete: true, canShare: true, canDownload: true },
        home_member: { canUpload: true, canDelete: false, canShare: false, canDownload: true },
        guest: { canUpload: false, canDelete: false, canShare: false, canDownload: true }
      };

      const userRole = user.role || "admin";
      const permissions = {
        ...(defaultPermissions[userRole] || defaultPermissions.guest),
        ...(user.permissions || {})
      };

      // Calculate used storage for this user
      let used = 0;
      Object.values(dbData.files || {}).forEach(f => {
        if (f.owner === user.email || f.ownerUid === user.uid) used += (f.size || 0);
      });

      const profileData = {
        uid: user.uid || userKey,
        email: user.email,
        name: user.name || user.displayName || "",
        avatar: user.avatar || "",
        role: userRole,
        permissions,
        storageQuotaBytes: user.storageQuotaBytes || null,
        usedStorageBytes: used,
        createdAt: user.createdAt || null,
        lastLogin: user.lastLogin || null,
      };

      return res.json({ success: true, profile: profileData });
    } else {
      const fallbackProfile = {
        uid: req.user.uid || "unknown",
        email: req.user.email || "",
        name: req.user.name || "",
        avatar: "",
        role: req.user.role || "user",
        permissions: { canUpload: false, canDelete: false, canShare: false, canDownload: true },
        usedStorageBytes: 0,
      };
      return res.json({ success: true, profile: fallbackProfile });
    }
  } catch (err) {
    console.error("/auth/me error:", err);
    res.status(500).json({ error: "Failed to fetch profile." });
  }
});

// POST /auth/update-password — Change the user's password
app.post("/auth/update-password", requireUserAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: "Current and new passwords are required." });
  }
  const complexity = validatePasswordComplexity(newPassword);
  if (!complexity.valid) {
    return res.status(400).json({ error: complexity.error });
  }
  try {
    const dbData = readDb();
    if (!dbData.users) dbData.users = {};
    const user = dbData.users[req.user.email] || Object.values(dbData.users).find(u => u.email === req.user.email);
    if (!user) return res.status(404).json({ error: "User not found." });

    const isValid = await bcrypt.compare(currentPassword, user.passwordHash || "");
    if (!isValid) return res.status(401).json({ error: "Incorrect current password." });

    user.passwordHash = await bcrypt.hash(newPassword, 12);
    user.tokenVersion = (user.tokenVersion || 0) + 1; // Global Logout
    user.failedLogins = 0;
    user.lockedUntil = null;
    writeDb(dbData);
    res.json({ success: true, message: "Password updated successfully." });
  } catch (err) {
    console.error("Update password error:", err);
    res.status(500).json({ error: "Failed to update password." });
  }
});

// =====================
// RBAC & USER MANAGEMENT
// =====================

app.post("/api/invites/generate", requireAdmin, async (req, res) => {
  const { role, email } = req.body;
  if (!["super_admin", "admin", "home_member", "guest"].includes(role)) {
    return res.status(400).json({ error: "Invalid role specified." });
  }

  // Only super_admin can create another super_admin or admin
  if ((role === "super_admin" || role === "admin") && req.userRole !== "super_admin") {
    return res.status(403).json({ error: "Only Super Admins can generate invites for Admins." });
  }

  const token = crypto.randomBytes(16).toString("hex");
  const dbData = readDb();
  
  dbData.invites[token] = {
    role,
    createdBy: req.user.email,
    createdAt: new Date().toISOString()
  };
  
  writeDb(dbData);
  logEvent("INVITE_GENERATED", { role, by: req.user.email, sentTo: email || null });
  
  // Build the invite URL using the best available domain source.
  const backendUrl = (dbData.settings?.customBaseUrl || "").replace(/\/+$/, "") ||
    (process.env.SERVER_BASE_URL || "").replace(/\/+$/, "") ||
    `${req.protocol}://${req.get("host")}`;
  const inviteUrl = `${backendUrl}/register?invite=${token}`;
  
  if (email) {
    try {
      await transporter.sendMail({
        from: `"LootOps Storage" <${process.env.SMTP_FROM || process.env.SMTP_USER || "info@lootops.me"}>`,
        to: email,
        subject: "You've been invited to LootOps Storage",
        html: `
          <div style="font-family: Arial, sans-serif; padding: 24px; color: #333; max-width: 500px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
            <div style="text-align: center; margin-bottom: 24px;">
              <div style="width: 48px; height: 48px; background: linear-gradient(135deg, #6366f1, #8b5cf6); border-radius: 12px; display: inline-block;"></div>
            </div>
            <h2 style="text-align: center; color: #0f172a; margin-top: 0;">You're Invited!</h2>
            <p style="font-size: 16px; color: #475569; line-height: 1.6; text-align: center;">
              You have been invited to join LootOps Storage with the role of <strong>${role.replace('_', ' ')}</strong>.
            </p>
            <div style="text-align: center; margin: 32px 0;">
              <a href="${inviteUrl}" style="background: linear-gradient(135deg, #6366f1, #4f46e5); color: white; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block; box-shadow: 0 4px 6px rgba(99,102,241,0.2);">Accept Invite</a>
            </div>
            <p style="color: #94a3b8; font-size: 13px; text-align: center; margin-bottom: 0;">This is a one-time use link.</p>
            <div style="margin-top: 32px; padding-top: 24px; border-top: 1px solid #f1f5f9; color: #94a3b8; font-size: 12px; text-align: center;">
              If the button doesn't work, copy and paste this URL into your browser:<br>
              <a href="${inviteUrl}" style="color: #6366f1; word-break: break-all;">${inviteUrl}</a>
            </div>
          </div>
        `
      });
    } catch (err) {
      console.error("Failed to send invite email:", err);
      return res.status(500).json({ error: "Invite generated, but failed to send email. You can copy the link manually.", token, inviteUrl });
    }
  }

  res.json({ success: true, token, role, inviteUrl, emailSent: !!email });
});

app.get("/api/users", requireAdmin, (req, res) => {
  const dbData = readDb();
  res.json({ success: true, users: dbData.users, invites: dbData.invites });
});

app.delete("/api/users/:email", requireSuperAdmin, async (req, res) => {
  const targetEmail = req.params.email;
  const dbData = readDb();
  
  if (targetEmail === "setupg98@gmail.com") {
    return res.status(403).json({ error: "The primary owner account cannot be deleted." });
  }

  if (targetEmail === req.user.email) {
    return res.status(400).json({ error: "You cannot delete your own account." });
  }
  
  if (!dbData.users[targetEmail]) {
    return res.status(404).json({ error: "User not found." });
  }
  
  // Try to delete from Firebase
  try {
    
    const dbData = readDb();
      if (!dbData.users) dbData.users = {};
      delete dbData.users[userRecord.uid];
      writeDb(dbData);
  } catch (err) {
    console.warn(`Could not delete ${targetEmail} from Firebase (might already be deleted):`, err.message);
  }

  delete dbData.users[targetEmail];
  writeDb(dbData);
  logEvent("USER_DELETED", { targetEmail, by: req.user.email });
  
  res.json({ success: true });
});

app.put("/api/users/:email/role", requireSuperAdmin, (req, res) => {
  const targetEmail = req.params.email;
  const { role } = req.body;
  
  if (!["super_admin", "admin", "home_member", "guest"].includes(role)) {
    return res.status(400).json({ error: "Invalid role." });
  }

  if (targetEmail === "setupg98@gmail.com" && role !== "super_admin") {
    return res.status(403).json({ error: "The primary owner account must remain a super admin." });
  }
  
  const dbData = readDb();
  if (!dbData.users[targetEmail]) {
    return res.status(404).json({ error: "User not found." });
  }
  
  dbData.users[targetEmail].role = role;
  writeDb(dbData);
  logEvent("USER_ROLE_CHANGED", { targetEmail, newRole: role, by: req.user.email });
  
  res.json({ success: true, user: dbData.users[targetEmail] });
});

app.put("/api/users/:email/permissions", requireSuperAdmin, (req, res) => {
  const targetEmail = req.params.email;
  const { permissions } = req.body;
  
  if (targetEmail === "setupg98@gmail.com") {
    return res.status(403).json({ error: "Cannot modify the primary owner's permissions." });
  }
  
  const dbData = readDb();
  if (!dbData.users[targetEmail]) {
    return res.status(404).json({ error: "User not found." });
  }
  
  // Merge the existing permissions (if any) with the new overrides
  dbData.users[targetEmail].permissions = {
    ...(dbData.users[targetEmail].permissions || {}),
    ...permissions
  };
  
  writeDb(dbData);
  logEvent("USER_PERMISSIONS_CHANGED", { targetEmail, newPermissions: permissions, by: req.user.email });
  
  res.json({ success: true, permissions: dbData.users[targetEmail].permissions });
});

app.put("/api/users/:email/suspend", requireAdmin, (req, res) => {
  const targetEmail = req.params.email;
  const { suspended } = req.body;
  
  if (targetEmail === "setupg98@gmail.com") {
    return res.status(403).json({ error: "Cannot suspend the primary owner." });
  }
  
  const dbData = readDb();
  if (!dbData.users[targetEmail]) {
    return res.status(404).json({ error: "User not found." });
  }
  
  dbData.users[targetEmail].suspended = !!suspended;
  writeDb(dbData);
  logEvent("USER_SUSPENDED_TOGGLE", { targetEmail, suspended, by: req.user.email });
  
  res.json({ success: true, suspended: dbData.users[targetEmail].suspended });
});

app.post("/api/users/:email/reset-password", requireAdmin, async (req, res) => {
  const targetEmail = req.params.email;
  const dbData = readDb();
  const user = dbData.users[targetEmail];
  
  if (!user) {
    return res.status(404).json({ error: "User not found." });
  }
  
  try {
    const token = crypto.randomBytes(32).toString("hex");
    user.resetToken = token;
    user.resetTokenExpiry = Date.now() + 3600000; // 1 hour
    writeDb(dbData);
    
    if (transporter) {
      const resetLink = `${(dbData.settings?.customBaseUrl || process.env.NEXT_PUBLIC_APP_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "")}/reset-password?token=${token}`;
      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: targetEmail,
        subject: "Reset your password",
        html: `
          <div style="font-family:sans-serif;padding:40px 20px;background:#f8fafc;text-align:center;">
            <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:16px;padding:40px;">
              <h2 style="color:#ef4444;margin-top:0;">Reset Your Password</h2>
              <p style="color:#64748b;">An administrator has requested a password reset for your account. Click the button below to choose a new one.</p>
              <a href="${resetLink}" style="display:inline-block;background:#ef4444;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600;margin-top:16px;">Reset Password</a>
            </div>
          </div>
        `,
      });
    }
    
    logEvent("ADMIN_SENT_PASSWORD_RESET", { targetEmail, by: req.user.email });
    res.json({ success: true, message: "Password reset email sent." });
  } catch (err) {
    console.error("Admin Reset password error:", err);
    res.status(500).json({ error: "Failed to send password reset email." });
  }
});

app.delete("/api/invites/:token", requireAdmin, (req, res) => {
  const { token } = req.params;
  const dbData = readDb();
  
  if (!dbData.invites[token]) {
    return res.status(404).json({ error: "Invite not found." });
  }
  
  delete dbData.invites[token];
  writeDb(dbData);
  res.json({ success: true });
});

// PUT /auth/me — Update the current user's profile
app.put("/auth/me", requireUserAuth, async (req, res) => {
  const { name, avatar, metadata } = req.body;
  const updates = {};
  if (name !== undefined) updates.name = name;
  if (avatar !== undefined) updates.avatar = avatar;
  if (metadata !== undefined) updates.metadata = metadata;

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ error: "No fields to update provided." });
  }
  try {
    const dbData = readDb();
      if (!dbData.users) dbData.users = {};
      if (!dbData.users[req.user.email]) dbData.users[req.user.email] = {};
      Object.assign(dbData.users[req.user.email], updates);
      writeDb(dbData);
    if (name) {
      
    }
    res.json({ success: true, updated: updates });
  } catch (err) {
    res.status(500).json({ error: "Failed to update profile." });
  }
});

// DELETE /auth/me — Delete the current user's own account
app.delete("/auth/me", requireUserAuth, async (req, res) => {
  try {
    const dbData = readDb();
      if (!dbData.users) dbData.users = {};
      delete dbData.users[req.user.uid];
      if (!dbData.security) dbData.security = {};
      delete dbData.security[req.user.uid];
      writeDb(dbData);
    
    res.json({ success: true, message: "Account deleted." });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete account." });
  }
});

// GET /admin/users — List all users (api-key protected)
app.get("/admin/users", requireAuth, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const dbData = readDb();
      if (!dbData.users) dbData.users = {};
      const users = Object.values(dbData.users)
        .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
        .slice(0, limit);
    res.json({ success: true, count: users.length, users });
  } catch (err) {
    res.status(500).json({ error: "Failed to list users." });
  }
});

// GET /admin/users/:uid — Get a specific user
app.get("/admin/users/:uid", requireAuth, async (req, res) => {
  try {
    const dbData = readDb();
      if (!dbData.users) dbData.users = {};
      const user = dbData.users[req.params.uid];
      if (!user) return res.status(404).json({ error: "User not found." });
      res.json({ success: true, profile: user });
  } catch (err) {
    res.status(500).json({ error: "Failed to get user." });
  }
});

// PUT /admin/users/:uid — Update any user's profile or role
app.put("/admin/users/:uid", requireAuth, async (req, res) => {
  const { name, avatar, role, metadata, storageQuotaBytes } = req.body;
  const updates = {};
  if (name !== undefined) updates.name = name;
  if (avatar !== undefined) updates.avatar = avatar;
  if (role !== undefined) updates.role = role;
  if (metadata !== undefined) updates.metadata = metadata;
  if (storageQuotaBytes !== undefined) updates.storageQuotaBytes = storageQuotaBytes;


  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ error: "No fields to update provided." });
  }
  try {
    const dbData = readDb();
      if (!dbData.users) dbData.users = {};
      if (!dbData.users[req.params.uid]) dbData.users[req.params.uid] = {};
      Object.assign(dbData.users[req.params.uid], updates);
      writeDb(dbData);
    
    res.json({ success: true, updated: updates });
  } catch (err) {
    res.status(500).json({ error: "Failed to update user." });
  }
});

// DELETE /admin/users/:uid — Delete any user
app.delete("/admin/users/:uid", requireAuth, async (req, res) => {
  try {
    const dbData = readDb();
      if (!dbData.users) dbData.users = {};
      delete dbData.users[req.params.uid];
      if (!dbData.security) dbData.security = {};
      delete dbData.security[req.params.uid];
      writeDb(dbData);
    
    res.json({ success: true, message: "User deleted." });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete user." });
  }
});

// =====================
// SYSTEM CONTROLS
// =====================

// POST /admin/system/reboot — reboots the host machine using provided password
app.post("/admin/system/reboot", requireAuth, (req, res) => {
  logEvent("SYSTEM_REBOOT", { triggeredBy: req.user?.email || "unknown" });
  // Respond FIRST so the client receives the success before the connection drops
  res.json({ success: true, message: "Server is rebooting…" });
  setTimeout(() => {
    exec("echo subhan | sudo -S reboot", (err) => {
      if (err) console.error("Reboot command failed:", err.message);
    });
  }, 500);
});

// POST /admin/system/shutdown — shuts down the host machine using provided password
app.post("/admin/system/shutdown", requireAuth, (req, res) => {
  logEvent("SYSTEM_SHUTDOWN", { triggeredBy: req.user?.email || "unknown" });
  res.json({ success: true, message: "Server is shutting down…" });
  setTimeout(() => {
    exec("echo subhan | sudo -S shutdown -h now", (err) => {
      if (err) console.error("Shutdown command failed:", err.message);
    });
  }, 500);
});

// =====================
// MAKE-A-COPY (BACKUPS) ENGINE
// =====================
async function createBackup() {
  return new Promise((resolve, reject) => {
    try {
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      const backupFilename = `backup-${timestamp}.zip`;
      const backupFilepath = path.join(BACKUPS_PATH, backupFilename);

      const output = fs.createWriteStream(backupFilepath);
      const archive = archiver("zip", { zlib: { level: 9 } });

      output.on("close", () => {
        const sizeBytes = archive.pointer();
        const sizeMB = (sizeBytes / (1024 * 1024)).toFixed(2);

        // Auto-delete empty backups — a 0-byte zip means nothing was archived
        if (sizeBytes === 0) {
          try { fs.unlinkSync(backupFilepath); } catch (e) {}
          const errMsg = "Backup produced an empty archive (0 bytes) and was automatically deleted.";
          console.warn(`⚠️ ${errMsg}`);
          logEvent("BACKUP_FAILED", { filename: backupFilename, error: errMsg });
          return reject(new Error(errMsg));
        }

        console.log(`⚡ Backup completed: ${backupFilename} (${sizeMB} MB)`);
        
        logEvent("BACKUP_CREATED", { filename: backupFilename, sizeBytes, sizeMB });
        sendSystemAlertEmail(
          "Backup Created Successfully",
          `A redundant server backup has been created: <strong>${backupFilename}</strong> (${sizeMB} MB).`,
          "💾"
        );

        // Keep only the 7 most recent backups
        try {
          const files = fs.readdirSync(BACKUPS_PATH)
            .filter(f => f.startsWith("backup-") && f.endsWith(".zip"))
            .map(f => ({
              name: f,
              path: path.join(BACKUPS_PATH, f),
              time: fs.statSync(path.join(BACKUPS_PATH, f)).mtime.getTime()
            }))
            .sort((a, b) => b.time - a.time);

          if (files.length > 7) {
            const filesToDelete = files.slice(7);
            for (const file of filesToDelete) {
              fs.unlinkSync(file.path);
              logEvent("BACKUP_DELETED_OLD", { filename: file.name });
            }
          }
        } catch (cleanupErr) {
          console.error("Error cleaning up old backups:", cleanupErr);
        }

        resolve({ filename: backupFilename, sizeBytes });
      });

      archive.on("error", (err) => {
        console.error("Backup archive error:", err);
        logEvent("BACKUP_FAILED", { error: err.message });
        sendSystemAlertEmail(
          "Backup Failed",
          `Server backup failed to create. Error: ${err.message}`,
          "❌"
        );
        reject(err);
      });

      archive.pipe(output);

      // We want to backup MobileBackups directory, but if it doesn't exist, we will backup all other user directories inside UPLOAD_PATH.
      const mobileBackupsPath = path.join(UPLOAD_PATH, "MobileBackups");
      if (fs.existsSync(mobileBackupsPath)) {
        archive.directory(mobileBackupsPath, "MobileBackups");
      } else {
        // Fallback: Backup all files and folders under UPLOAD_PATH EXCEPT _thumbnails, _trash, and _backups
        const items = fs.readdirSync(UPLOAD_PATH);
        for (const item of items) {
          if (item === "_thumbnails" || item === "_trash" || item === "_backups" || item === "db.json") {
            continue;
          }
          const itemPath = path.join(UPLOAD_PATH, item);
          const stat = fs.statSync(itemPath);
          if (stat.isDirectory()) {
            archive.directory(itemPath, item);
          } else {
            archive.file(itemPath, { name: item });
          }
        }
      }

      archive.finalize();
    } catch (err) {
      console.error("Backup creation failed:", err);
      logEvent("BACKUP_FAILED", { error: err.message });
      reject(err);
    }
  });
}

// Schedule automated daily backups at 2 AM
cron.schedule("0 2 * * *", () => {
  console.log("⏰ Running scheduled daily backup...");
  createBackup().catch(err => console.error("Scheduled backup failed:", err));
});

// GET /admin/backups — lists all available ZIP backups
app.get("/admin/backups", requireAuth, (req, res) => {
  try {
    const files = fs.readdirSync(BACKUPS_PATH)
      .filter(f => f.startsWith("backup-") && f.endsWith(".zip"))
      .map(f => {
        const filePath = path.join(BACKUPS_PATH, f);
        const stat = fs.statSync(filePath);
        return {
          name: f,
          size: stat.size,
          createdAt: stat.mtime
        };
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    res.json(files);
  } catch (err) {
    res.status(500).json({ error: "Failed to list backups" });
  }
});

// POST /admin/backups/create — trigger a manual backup
app.post("/admin/backups/create", requireAuth, async (req, res) => {
  try {
    const result = await createBackup();
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to create backup" });
  }
});

// GET /admin/backups/download/:filename — downloads a specific backup zip
app.get("/admin/backups/download/:filename", requireAuth, (req, res) => {
  const { filename } = req.params;
  const safeFilename = filename.replace(/[^a-zA-Z0-9.\-_]/g, "_");
  const filePath = path.join(BACKUPS_PATH, safeFilename);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: "Backup not found" });
  }

  logEvent("BACKUP_DOWNLOADED", { filename: safeFilename, triggeredBy: req.user?.email || "unknown" });
  res.download(filePath, safeFilename);
});

// DELETE /admin/backups/:filename — deletes a backup file
app.delete("/admin/backups/:filename", requireAuth, (req, res) => {
  const { filename } = req.params;
  const safeFilename = filename.replace(/[^a-zA-Z0-9.\-_]/g, "_");
  const filePath = path.join(BACKUPS_PATH, safeFilename);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: "Backup not found" });
  }

  try {
    fs.unlinkSync(filePath);
    logEvent("BACKUP_DELETED", { filename: safeFilename, triggeredBy: req.user?.email || "unknown" });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete backup" });
  }
});

// =====================
// PUBLIC ROUTES
// =====================
app.get("/api/public-files", (req, res) => {
  // Return only files where isPublic is explicitly true
  const publicFiles = fileCache.filter(file => file.isPublic === true);
  res.json(publicFiles);
});

// =====================
// SERVER SYSTEM METRICS (SSE)
// =====================
app.get("/admin/system/stream", requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders(); // flush the headers to establish SSE

  const sendMetrics = () => {
    osUtils.cpuUsage((cpuPercent) => {
      const metrics = {
        cpu: Math.round(cpuPercent * 100),
        memory: Math.round((1 - osUtils.freememPercentage()) * 100),
        uptime: os.uptime(),
        timestamp: Date.now()
      };
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(metrics)}\n\n`);
      }
    });
  };

  // Send first metric instantly
  sendMetrics();
  
  // Stream metrics every 1 second
  const intervalId = setInterval(sendMetrics, 1000);

  req.on('close', () => {
    clearInterval(intervalId);
  });
});

// =====================
// DEPLOYMENTS & ANALYTICS API
// =====================

function checkProjectAccess(project, user) {
  if (!project || !user) return false;
  if (user.role === "super_admin" || user.role === "admin") return true;
  const userEmail = (user.email || "").toLowerCase();
  const userUid = user.uid;
  const pOwner = (project.owner || "").toLowerCase();
  if (pOwner && pOwner === userEmail) return true;
  if (project.ownerId && project.ownerId === userUid) return true;
  return false;
}

const requireProjectAccess = (req, res, next) => {
  const id = req.params.id || req.params.projectId;
  if (!id) return res.status(400).json({ error: "Missing project ID" });
  const project = deploymentEngine.getProject(id);
  if (!project) return res.status(404).json({ error: "Project not found" });
  if (!checkProjectAccess(project, req.user)) {
    return res.status(403).json({ error: "Access denied: you do not have permission for this deployment project." });
  }
  req.project = project;
  next();
};

const requireDeploymentAdmin = (req, res, next) => {
  if (req.user && (req.user.role === "super_admin" || req.user.role === "admin")) {
    return next();
  }
  return res.status(403).json({ error: "Administrator privileges required" });
};


app.get("/api/deployments/uptime/:id", requireAuth, requireProjectAccess, async (req, res) => {
  const { id } = req.params;
  let history = projectWatchdog.readUptime(id);
  if ((!history || history.length === 0 || req.query.check === "true") && req.project && req.project.status === "running") {
    try {
      const pingRes = await projectWatchdog.pingAndRecord(id);
      if (pingRes && pingRes.history) {
        history = pingRes.history;
      }
    } catch (e) {
      console.error(`[Project Watchdog] Manual ping failed for ${id}:`, e);
    }
  }
  res.json({ history: history || [] });
});

app.get("/analytics/script.js", (req, res) => {
  const projectId = req.query.projectId || "";
  res.type('.js');
  res.setHeader("Access-Control-Allow-Origin", "*");
  let fallbackUrl = (process.env.STORAGE_SERVER_URL || process.env.NEXT_PUBLIC_API_URL || 'https://server.lootops.me').replace(/\/+$/, '');
  if (fallbackUrl.includes('localhost') || fallbackUrl.includes('127.0.0.1')) {
    fallbackUrl = 'https://server.lootops.me';
  }
  res.send(`
    (function() {
      if (typeof window === 'undefined') return;
      var track = function() {
        var perf = window.performance && window.performance.getEntriesByType ? window.performance.getEntriesByType('navigation')[0] : null;
        var loadTime = perf ? Math.round(perf.loadEventEnd || perf.domComplete || perf.responseEnd || 0) : 0;
        var data = {
          url: window.location.href,
          ref: document.referrer || 'Direct',
          ua: navigator.userAgent,
          sw: window.screen ? window.screen.width : window.innerWidth,
          sh: window.screen ? window.screen.height : window.innerHeight,
          load: loadTime
        };
        var scriptSrc = (document.currentScript && document.currentScript.src) ? document.currentScript.src : '';
        var base = '';
        try {
          if (scriptSrc) {
            base = (new URL(scriptSrc)).origin;
          }
        } catch(e) {}
        if (!base) {
          base = '${fallbackUrl}';
        }
        var endpoint = base + '/api/analytics/track?projectId=' + encodeURIComponent('${projectId}');
        try {
          if (navigator.sendBeacon) {
            var blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
            if (navigator.sendBeacon(endpoint, blob)) return;
          }
        } catch(e) {}
        fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
          keepalive: true
        }).catch(function(){});
      };

      if (document.readyState === 'complete') {
        track();
      } else {
        window.addEventListener('load', function() {
          setTimeout(track, 100);
        });
      }
    })();
  `);
});

app.options("/api/analytics/track", (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.sendStatus(204);
});

app.post("/api/analytics/track", (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const projectId = req.query.projectId;
  if (!projectId) return res.status(400).send("No project ID");
  
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch(e) { body = {}; }
  }
  analyticsEngine.recordPageView(projectId, body || {}, ip);
  res.json({ success: true });
});

app.get("/api/deployments/analytics/:id", requireAuth, requireProjectAccess, (req, res) => {
  const stats = analyticsEngine.readStats(req.params.id) || null;
  res.json({ success: true, stats });
});

// =====================
// NOTES API
// =====================

function verifyVaultToken(req) {
  const token = req.headers["x-vault-token"] || req.query.vault_token;
  if (!token) return false;
  const email = req.user.email || req.user.uid;
  if (!vaultTokens[token] || vaultTokens[token].email !== email || vaultTokens[token].expires < Date.now()) {
    return false;
  }
  return true;
}


// =====================
// APPS & ROOMS API
// =====================
// -------------------------
// APPS FOLDERS ENDPOINTS
// -------------------------
app.get("/api/apps/folders", requireAuth, (req, res) => {
  try {
    const folders = appsEngine.getFolders();
    res.json({ folders: folders || [] });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch folders" });
  }
});

app.post("/api/apps/folders", requireAuth, (req, res) => {
  try {
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: "Folder name required" });
    const folder = appsEngine.createFolder(name);
    res.json({ folder });
  } catch (err) {
    res.status(500).json({ error: "Failed to create folder" });
  }
});

app.put("/api/apps/folders/:folderId", requireAuth, (req, res) => {
  try {
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: "Folder name required" });
    const folder = appsEngine.updateFolder(req.params.folderId, name);
    if (!folder) return res.status(404).json({ error: "Folder not found" });
    res.json({ folder });
  } catch (err) {
    res.status(500).json({ error: "Failed to update folder" });
  }
});

app.delete("/api/apps/folders/:folderId", requireAuth, (req, res) => {
  try {
    appsEngine.deleteFolder(req.params.folderId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete folder" });
  }
});

const RESERVED_SUBDOMAINS = new Set([
  "admin", "api", "app", "auth", "static", "cdn", "mail", "email", "smtp", "imap", "pop",
  "ftp", "ssh", "vpn", "dns", "ns1", "ns2", "root", "login", "signup", "register", "dashboard",
  "status", "health", "metrics", "dev", "staging", "prod", "production", "test", "demo",
  "storage", "backend", "cloud", "support", "help", "docs", "billing", "pay", "payment",
  "lootops", "internal", "gateway", "proxy", "ws", "socket", "graphql", "assets", "public"
]);

function validateSubdomainFormat(sub) {
  if (!sub || typeof sub !== "string") {
    return { valid: false, reason: "Subdomain cannot be empty" };
  }
  const clean = sub.trim().toLowerCase();
  if (clean.length < 2) {
    return { valid: false, reason: "Subdomain must be at least 2 characters long" };
  }
  if (clean.length > 63) {
    return { valid: false, reason: "Subdomain cannot exceed 63 characters" };
  }
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(clean)) {
    return { valid: false, reason: "Subdomain can only contain lowercase letters, numbers, and hyphens (cannot start or end with a hyphen)" };
  }
  if (clean.includes("--")) {
    return { valid: false, reason: "Subdomain cannot contain consecutive hyphens" };
  }
  if (RESERVED_SUBDOMAINS.has(clean)) {
    return { valid: false, reason: `'${clean}' is a reserved system subdomain` };
  }
  return { valid: true, clean };
}

function checkSubdomainAvailabilityInternal(subdomain, baseDomain = "lootops.me", excludeAppId = null, excludeProjectId = null) {
  const formatCheck = validateSubdomainFormat(subdomain);
  const cleanSub = formatCheck.clean || (subdomain || "").trim().toLowerCase();
  const cleanBase = (baseDomain || "lootops.me").trim().toLowerCase().replace(/^\./, "");
  const fullDomain = `${cleanSub}.${cleanBase}`;

  if (!formatCheck.valid) {
    return {
      available: false,
      subdomain: cleanSub,
      baseDomain: cleanBase,
      fullDomain,
      reason: formatCheck.reason,
      suggestions: generateSubdomainSuggestions(cleanSub, cleanBase, excludeAppId, excludeProjectId)
    };
  }

  // 1. Check Apps
  const apps = appsEngine.getApps();
  const collidingApp = apps.find(a => {
    if (excludeAppId && a.id === excludeAppId) return false;
    const aFull = `${(a.subdomain || "").toLowerCase()}.${(a.baseDomain || "lootops.me").toLowerCase()}`;
    return aFull === fullDomain || (a.customDomain && a.customDomain.toLowerCase() === fullDomain);
  });

  if (collidingApp) {
    return {
      available: false,
      canTransfer: true,
      ownerType: "app",
      ownerName: collidingApp.name || collidingApp.id,
      ownerId: collidingApp.id,
      subdomain: cleanSub,
      baseDomain: cleanBase,
      fullDomain,
      reason: `Already in use by App '${collidingApp.name || collidingApp.id}'`,
      suggestions: generateSubdomainSuggestions(cleanSub, cleanBase, excludeAppId, excludeProjectId)
    };
  }

  // 2. Check Deployments
  try {
    const deploymentEngine = require("./deployment_engine");
    const projects = deploymentEngine.readProjects();
    const collidingProject = projects.find(p => {
      if (excludeProjectId && p.id === excludeProjectId) return false;
      const domains = Array.isArray(p.domains) ? p.domains : (p.domain ? [p.domain] : []);
      return domains.some(d => d && d.toLowerCase() === fullDomain);
    });

    if (collidingProject) {
      return {
        available: false,
        canTransfer: true,
        ownerType: "project",
        ownerName: collidingProject.name || collidingProject.id,
        ownerId: collidingProject.id,
        subdomain: cleanSub,
        baseDomain: cleanBase,
        fullDomain,
        reason: `Already in use by Deployment '${collidingProject.name || collidingProject.id}'`,
        suggestions: generateSubdomainSuggestions(cleanSub, cleanBase, excludeAppId, excludeProjectId)
      };
    }
  } catch (e) {
    console.warn("Deployments check error in checkSubdomainAvailability:", e.message);
  }

  // 3. Check Cloudflare Routes
  try {
    const routes = cloudflareManager.getRoutes();
    const collidingRoute = routes.find(r => r.hostname && r.hostname.toLowerCase() === fullDomain);
    if (collidingRoute) {
      return {
        available: false,
        canTransfer: true,
        subdomain: cleanSub,
        baseDomain: cleanBase,
        fullDomain,
        reason: `Already bound in Cloudflare Tunnel route`,
        suggestions: generateSubdomainSuggestions(cleanSub, cleanBase, excludeAppId, excludeProjectId)
      };
    }
  } catch (e) {}

  return {
    available: true,
    subdomain: cleanSub,
    baseDomain: cleanBase,
    fullDomain,
    reason: "Available",
    suggestions: []
  };
}

function generateSubdomainSuggestions(subdomain, baseDomain, excludeAppId, excludeProjectId) {
  const base = (subdomain || "app").replace(/[^a-z0-9-]/g, "").replace(/^-+|-+$/g, "") || "app";
  const candidates = [
    `${base}-app`,
    `${base}-web`,
    `${base}-live`,
    `${base}-hq`,
    `${base}-pro`,
    `${base}2`,
    `my-${base}`,
    `get-${base}`
  ];

  const results = [];
  for (const candidate of candidates) {
    const check = checkSubdomainAvailabilityInternal(candidate, baseDomain, excludeAppId, excludeProjectId);
    if (check.available) {
      results.push(candidate);
      if (results.length >= 4) break;
    }
  }
  return results;
}

app.get(["/api/subdomain/check", "/api/apps/check-subdomain", "/api/deployments/check-domain"], (req, res) => {
  try {
    let { subdomain, baseDomain, domain, fullDomain, excludeAppId, excludeProjectId } = req.query;
    
    if (domain || fullDomain) {
      const target = (domain || fullDomain).trim().toLowerCase();
      const parts = target.split(".");
      if (parts.length >= 2) {
        subdomain = parts[0];
        baseDomain = parts.slice(1).join(".");
      } else {
        subdomain = target;
      }
    }

    if (!subdomain) {
      return res.status(400).json({ available: false, error: "Subdomain is required", reason: "Subdomain is required" });
    }

    const result = checkSubdomainAvailabilityInternal(subdomain, baseDomain || "lootops.me", excludeAppId, excludeProjectId);
    res.json(result);
  } catch (err) {
    console.error("Subdomain check error:", err);
    res.status(500).json({ available: false, error: err.message, reason: "Server error checking subdomain" });
  }
});

app.get("/api/apps", requireAuth, (req, res) => {
  try {
    const appsList = appsEngine.getApps();
    res.json({ apps: appsList });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch apps" });
  }
});

app.post("/api/apps", requireAuth, async (req, res) => {
  try {
    const { name, subdomain, baseDomain, customId, forceTransfer, folderId } = req.body;
    if (!name || !subdomain) return res.status(400).json({ error: "Name and subdomain required" });
    
    const fullDomain = `${subdomain}.${baseDomain || 'lootops.me'}`;
    const existingRoutes = cloudflareManager.getRoutes();
    const routeExists = existingRoutes.some(r => r.hostname === fullDomain);
    
    if (routeExists && !forceTransfer) {
      return res.status(409).json({ error: `Domain ${fullDomain} is already in use by another project.`, canTransfer: true });
    }
    
    if (forceTransfer) {
      // 1. Clean up from Apps
      const apps = appsEngine.getApps();
      for (const a of apps) {
        if (`${a.subdomain}.${a.baseDomain || 'lootops.me'}` === fullDomain) {
          appsEngine.updateApp(a.id, { subdomain: a.subdomain + "-" + Date.now().toString().slice(-4) });
        }
      }
      
      // 2. Clean up from Deployments
      try {
        const deploymentEngine = require("./deployment_engine");
        const projects = deploymentEngine.readProjects();
        for (const p of projects) {
          if (p.domains && p.domains.includes(fullDomain)) {
            const newDomains = p.domains.filter(d => d !== fullDomain);
            deploymentEngine.updateProject(p.id, { domains: newDomains });
          }
        }
      } catch (e) {
        console.warn("Could not check deployment engine for domain conflict:", e.message);
      }
      
      // 3. Remove Cloudflare Route
      try {
        await cloudflareManager.deleteRoute(fullDomain).catch(() => {});
      } catch(e) {}
    }
    
    const newApp = appsEngine.createApp(name, subdomain, baseDomain, customId, folderId);
    if (req.body.icon || req.body.favicon || req.body.logo) {
      appsEngine.updateApp(newApp.id, { 
        icon: req.body.icon, 
        favicon: req.body.favicon, 
        logo: req.body.logo 
      });
    }
    try {
      await cloudflareManager.addRoute(fullDomain, PORT);
    } catch (cfErr) {
      console.warn("Could not add CF route for new app:", cfErr.message);
    }
    res.json({ success: true, app: appsEngine.getApps().find(a => a.id === newApp.id) || newApp });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create app" });
  }
});

app.put("/api/apps/:appId", requireAuth, async (req, res) => {
  try {
    const { appId } = req.params;
    const { name, subdomain, baseDomain, forceTransfer, discordWebhookUrl, folderId, icon, favicon, logo } = req.body;
    
    const oldApp = appsEngine.getApps().find(a => a.id === appId);
    if (!oldApp) return res.status(404).json({ error: "App not found" });
    const oldDomain = `${oldApp.subdomain}.${oldApp.baseDomain || 'lootops.me'}`;
    const newDomain = `${subdomain}.${baseDomain || 'lootops.me'}`;
    
    if (oldDomain !== newDomain) {
      const existingRoutes = cloudflareManager.getRoutes();
      const routeExists = existingRoutes.some(r => r.hostname === newDomain);
      
      if (routeExists && !forceTransfer) {
        return res.status(409).json({ error: `Domain ${newDomain} is already in use by another project.`, canTransfer: true });
      }
      
      if (forceTransfer) {
        // Clean up Apps
        const apps = appsEngine.getApps();
        for (const a of apps) {
          if (a.id !== appId && `${a.subdomain}.${a.baseDomain || 'lootops.me'}` === newDomain) {
            appsEngine.updateApp(a.id, { subdomain: a.subdomain + "-" + Date.now().toString().slice(-4) });
          }
        }
        
        // Clean up Deployments
        try {
          const deploymentEngine = require("./deployment_engine");
          const projects = deploymentEngine.readProjects();
          for (const p of projects) {
            if (p.domains && p.domains.includes(newDomain)) {
              const newDomains = p.domains.filter(d => d !== newDomain);
              deploymentEngine.updateProject(p.id, { domains: newDomains });
            }
          }
        } catch (e) {}
        
        try {
          await cloudflareManager.deleteRoute(newDomain).catch(() => {});
        } catch(e) {}
      }
    }
    const updates = { name, subdomain, baseDomain, discordWebhookUrl };
    if (folderId !== undefined) updates.folderId = folderId;
    if (icon !== undefined) updates.icon = icon;
    if (favicon !== undefined) updates.favicon = favicon;
    if (logo !== undefined) updates.logo = logo;
    const updated = appsEngine.updateApp(appId, updates);
    
    if (oldDomain !== newDomain) {
      try {
        await cloudflareManager.deleteRoute(oldDomain).catch(() => {});
        await cloudflareManager.addRoute(newDomain, PORT);
      } catch (cfErr) {
        console.warn("Could not update CF route for app:", cfErr.message);
      }
    }
    
    res.json({ success: true, app: updated });
  } catch (err) {
    res.status(500).json({ error: "Failed to update app" });
  }
});

app.delete("/api/apps/:appId", requireAuth, async (req, res) => {
  try {
    const { appId } = req.params;
    const appToDelete = appsEngine.getApps().find(a => a.id === appId);
    appsEngine.deleteApp(appId);
    
    if (appToDelete) {
      try {
        const fullDomain = `${appToDelete.subdomain}.${appToDelete.baseDomain || 'lootops.me'}`;
        await cloudflareManager.deleteRoute(fullDomain).catch(() => {});
      } catch(e) {}
    }
    
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete app" });
  }
});

// --- Remote Config ---
app.get("/api/apps/:appId/config", requireAuth, (req, res) => {
  try {
    const { appId } = req.params;
    const appsList = appsEngine.getApps();
    const app = appsList.find(a => a.id === appId);
    if (!app) return res.status(404).json({ error: "App not found" });
    res.json({ config: app.config || {} });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch config" });
  }
});

app.put("/api/apps/:appId/config", requireAuth, (req, res) => {
  try {
    const { appId } = req.params;
    const config = req.body;
    const updated = appsEngine.updateAppConfig(appId, config);
    if (!updated) return res.status(404).json({ error: "App not found" });
    res.json({ success: true, config: updated });
  } catch (err) {
    res.status(500).json({ error: "Failed to update config" });
  }
});

// App Hosted Pages API (Dashboard)
app.get("/api/apps/:appId/pages", requireAuth, (req, res) => {
  try {
    const { appId } = req.params;
    const pages = appsEngine.getAppPages(appId);
    res.json({ success: true, pages });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch pages" });
  }
});

app.put("/api/apps/:appId/pages", requireAuth, (req, res) => {
  try {
    const { appId } = req.params;
    const { pages } = req.body;
    const updated = appsEngine.updateAppPages(appId, pages);
    if (!updated) return res.status(404).json({ error: "App not found" });
    res.json({ success: true, pages: updated.pages });
  } catch (err) {
    res.status(500).json({ error: "Failed to update pages" });
  }
});

// Public Config Endpoint (Android)
app.get("/api/apps/config", (req, res) => {
  try {
    const apiKey = req.headers["x-api-key"] || req.query.apiKey;
    if (!apiKey) return res.status(401).json({ error: "Missing API Key" });
    
    const config = appsEngine.getAppConfig(apiKey);
    if (!config) return res.status(401).json({ error: "Invalid API Key" });
    
    res.json(config);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch config" });
  }
});

// --- Analytics ---
app.get("/api/apps/:appId/analytics", requireAuth, (req, res) => {
  try {
    const { appId } = req.params;
    const events = appsEngine.getAppEvents(appId);
    res.json({ events });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch analytics" });
  }
});

// Public Analytics Endpoint (Android)
app.post("/api/apps/analytics/event", (req, res) => {
  try {
    const { apiKey, eventName, eventData, deviceInfo } = req.body;
    if (!apiKey || !eventName) return res.status(400).json({ error: "API Key and eventName required" });

    const apps = appsEngine.getApps();
    const app = apps.find(a => a.apiKey === apiKey);
    if (!app) return res.status(403).json({ error: "Invalid API Key" });

    const result = appsEngine.logAppEvent(app.id, eventName, eventData, deviceInfo);
    res.json({ success: true, eventId: result.id });
  } catch (err) {
    res.status(500).json({ error: "Failed to log event" });
  }
});

// Public App Hosted Pages Endpoint
app.get("/api/hosted/:subdomain", (req, res) => {
  try {
    const { subdomain } = req.params;
    const apps = appsEngine.getApps();
    const app = apps.find(a => 
      a.subdomain === subdomain || 
      `${a.subdomain}.${a.baseDomain || 'lootops.me'}` === subdomain ||
      a.id === subdomain
    );
    if (!app) return res.status(404).json({ error: "App not found" });

    res.json({ 
      success: true, 
      app: {
        id: app.id,
        name: app.name,
        subdomain: app.subdomain,
        baseDomain: app.baseDomain || 'lootops.me'
      },
      pages: app.pages || [] 
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch hosted pages" });
  }
});

// Public App Favicon & Logo Endpoints
app.get([
  "/api/hosted/:subdomain/favicon.ico", 
  "/api/hosted/:subdomain/favicon.svg", 
  "/api/hosted/:subdomain/favicon.png",
  "/api/hosted/:subdomain/logo.png",
  "/api/hosted/:subdomain/icon",
  "/api/hosted/:subdomain/apple-touch-icon.png"
], (req, res) => {
  try {
    const { subdomain } = req.params;
    const apps = appsEngine.getApps();
    const app = apps.find(a => 
      a.subdomain === subdomain || 
      `${a.subdomain}.${a.baseDomain || 'lootops.me'}` === subdomain ||
      a.id === subdomain
    );
    return appsEngine.serveAppFavicon(app, req, res);
  } catch (err) {
    res.status(500).send("Failed to serve favicon");
  }
});

app.get([
  "/api/apps/:appId/favicon", 
  "/api/apps/:appId/favicon.ico", 
  "/api/apps/:appId/favicon.svg",
  "/api/apps/:appId/favicon.png",
  "/api/apps/:appId/logo.png"
], (req, res) => {
  try {
    const { appId } = req.params;
    const apps = appsEngine.getApps();
    const app = apps.find(a => a.id === appId || a.subdomain === appId);
    return appsEngine.serveAppFavicon(app, req, res);
  } catch (err) {
    res.status(500).send("Failed to serve favicon");
  }
});

// Root fallback server logo endpoints
app.get(["/logo.png", "/favicon.png"], (req, res) => {
  const logoBuf = appsEngine.getServerLogoBuffer();
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "public, max-age=86400");
  return res.send(logoBuf);
});

// Public App Email Subscription / Waitlist Endpoint
app.post("/api/hosted/:subdomain/subscribe", (req, res) => {
  try {
    const { subdomain } = req.params;
    const { email } = req.body;
    if (!email || !email.includes("@")) {
      return res.status(400).json({ error: "Please provide a valid email address" });
    }

    const apps = appsEngine.getApps();
    const app = apps.find(a => 
      a.subdomain === subdomain || 
      `${a.subdomain}.${a.baseDomain || 'lootops.me'}` === subdomain ||
      a.id === subdomain
    );
    if (!app) return res.status(404).json({ error: "App not found" });

    const result = appsEngine.addSubscriber(app.id, email);
    res.json({ success: true, message: result.message, subscriber: result.subscriber });
  } catch (err) {
    res.status(500).json({ error: "Failed to process subscription: " + err.message });
  }
});

// Admin Subscribers API
app.get("/api/apps/:appId/subscribers", requireAuth, (req, res) => {
  try {
    const { appId } = req.params;
    const subscribers = appsEngine.getSubscribers(appId);
    res.json({ success: true, subscribers });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch subscribers" });
  }
});

app.delete("/api/apps/:appId/subscribers/:subscriberId", requireAuth, (req, res) => {
  try {
    const { appId, subscriberId } = req.params;
    const deleted = appsEngine.deleteSubscriber(appId, subscriberId);
    if (!deleted) return res.status(404).json({ error: "Subscriber not found" });
    res.json({ success: true, message: "Subscriber deleted" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete subscriber" });
  }
});

// --- Devices ---
app.get("/api/apps/:appId/devices", requireAuth, (req, res) => {
  try {
    const { appId } = req.params;
    const devices = appsEngine.getDevices(appId);
    res.json({ devices });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch devices" });
  }
});

app.delete("/api/apps/:appId/devices/:token", requireAuth, (req, res) => {
  try {
    const { appId, token } = req.params;
    const success = appsEngine.deleteDevice(appId, token);
    if (success) {
      res.json({ success: true });
    } else {
      res.status(404).json({ error: "Device not found" });
    }
  } catch (err) {
    res.status(500).json({ error: "Failed to delete device" });
  }
});

app.delete("/api/apps/:appId/crashes", requireAuth, (req, res) => {
  try {
    const success = appsEngine.clearCrashes(req.params.appId);
    if (success) {
      res.json({ success: true });
    } else {
      res.json({ success: true, message: "No crashes to clear" });
    }
  } catch (err) {
    res.status(500).json({ error: "Failed to clear crashes" });
  }
});

app.post("/api/apps/:appId/crash", (req, res) => {
  const { appId } = req.params;
  const { errorLog, deviceInfo, apiKey } = req.body;
  
  const appData = appsEngine.getAppByApiKey(apiKey);
  if (!appData || appData.id !== appId) {
    return res.status(401).json({ error: "Invalid API Key or App ID" });
  }
  
  try {
    const report = appsEngine.addCrashReport(appId, errorLog, deviceInfo);
    res.json({ success: true, report });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/apps/:appId/crashes", (req, res) => {
  const { appId } = req.params;
  try {
    const crashes = appsEngine.getCrashes(appId);
    res.json({ crashes });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post("/api/apps/:appId/notify", async (req, res) => {
  const { appId } = req.params;
  const { title, body, targetToken, icon } = req.body;
  if (!title || !body) return res.status(400).json({ error: "Title and body required" });

  try {
    const result = await appsEngine.sendNotification(appId, title, body, targetToken, icon);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post("/api/apps/:appId/register-device", (req, res) => {
  const { appId } = req.params;
  const { fcmToken, deviceName } = req.body;
  if (!fcmToken) return res.status(400).json({ error: "FCM token required" });
  try {
    appsEngine.registerDevice(appId, fcmToken, deviceName);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================
// APP NOTIFICATION SETTINGS
// =====================
app.get("/api/apps/notification-settings", requireAuth, (req, res) => {
  try {
    const settings = appsEngine.getNotificationSettings();
    res.json({ settings });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch notification settings: " + err.message });
  }
});

app.post("/api/apps/notification-settings", requireAuth, (req, res) => {
  try {
    const { settings } = req.body;
    const updated = appsEngine.updateNotificationSettings(settings);
    res.json({ success: true, settings: updated });
  } catch (err) {
    res.status(500).json({ error: "Failed to save notification settings: " + err.message });
  }
});

app.post("/api/apps/test-notification", requireAuth, async (req, res) => {
  try {
    const { type, webhookUrl, email } = req.body;
    if (type === "discord" || !type) {
      const targetUrl = webhookUrl || appsEngine.getNotificationSettings().discordWebhookUrl;
      if (!targetUrl) return res.status(400).json({ error: "No Discord webhook URL configured" });
      const payload = {
        embeds: [{
          title: "🧪 LootOps App Notification Test",
          description: "Discord alert delivery for all your hosted apps & rooms is functioning properly! You will receive crash reports, outage alerts, and updates here.",
          color: 5793266,
          footer: { text: "LootOps Apps & Rooms Notification Engine" },
          timestamp: new Date().toISOString()
        }]
      };
      const ok = await appsEngine.sendDiscordPayload(targetUrl, payload);
      if (!ok) return res.status(500).json({ error: "Failed to deliver message to Discord webhook" });
    }

    if (type === "email" || (!type && email)) {
      const targetEmail = email || appsEngine.getNotificationSettings().notificationEmails?.[0] || req.user?.email;
      if (!targetEmail) return res.status(400).json({ error: "No target email provided" });
      if (global.sendAppEmailAlert) {
        global.sendAppEmailAlert({
          to: [targetEmail],
          subject: "LootOps App Notification Test",
          title: "App Notification Test Successful",
          message: "Email alert delivery for your hosted apps & crash monitoring is configured correctly.",
          fields: [{ name: "Triggered By", value: req.user?.email || "Admin" }]
        });
      }
    }

    res.json({ success: true, message: "Test alert dispatched successfully" });
  } catch (err) {
    res.status(500).json({ error: "Failed to dispatch test notification: " + err.message });
  }
});

// =====================
// APP DATA BACKUP & RESTORE
// =====================
app.get("/api/apps/backup", requireAuth, (req, res) => {
  try {
    const backup = appsEngine.exportBackup();
    const filename = `lootops-apps-backup-${new Date().toISOString().slice(0, 10)}.json`;
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Type", "application/json");
    res.send(JSON.stringify(backup, null, 2));
  } catch (err) {
    res.status(500).json({ error: "Failed to generate apps backup: " + err.message });
  }
});

app.get("/api/apps/backup/zip", requireAuth, (req, res) => {
  try {
    const backup = appsEngine.exportBackup();
    const zipName = `lootops-all-apps-full-archive-${new Date().toISOString().slice(0, 10)}.zip`;
    res.setHeader("Content-Disposition", `attachment; filename="${zipName}"`);
    res.setHeader("Content-Type", "application/zip");

    const zipOptions = { zlib: { level: 9 } };
    const archive = typeof archiver === "function" 
      ? archiver("zip", zipOptions) 
      : (archiver.ZipArchive ? new archiver.ZipArchive(zipOptions) : archiver.create("zip", zipOptions));

    archive.on("error", (err) => {
      console.error("ZIP backup error:", err);
      if (!res.headersSent) res.status(500).json({ error: "Failed to generate ZIP archive: " + err.message });
    });

    archive.pipe(res);

    // 1. Full Master JSON Snapshot
    archive.append(JSON.stringify(backup, null, 2), { name: "backup_manifest.json" });

    // 2. Folders & Notification settings
    archive.append(JSON.stringify(backup.folders || [], null, 2), { name: "folders.json" });
    archive.append(JSON.stringify(backup.notificationSettings || {}, null, 2), { name: "notification_settings.json" });

    // 3. Structured app directories with ALL HTML, CSS, JS, and subscribers
    for (const app of (backup.apps || [])) {
      const folderKey = (app.subdomain || app.id || "app").replace(/[^a-zA-Z0-9_-]/g, "_");
      const appFolder = `apps/${folderKey}`;
      archive.append(JSON.stringify(app, null, 2), { name: `${appFolder}/app.json` });
      archive.append(JSON.stringify(app.config || {}, null, 2), { name: `${appFolder}/config.json` });
      
      const appCrashes = (backup.crashes || []).filter(c => c.appId === app.id);
      archive.append(JSON.stringify(appCrashes, null, 2), { name: `${appFolder}/crashes.json` });

      const appEvents = (backup.events || []).filter(e => e.appId === app.id);
      archive.append(JSON.stringify(appEvents, null, 2), { name: `${appFolder}/events.json` });

      const appDevices = (backup.devices || []).filter(d => d.appId === app.id);
      archive.append(JSON.stringify(appDevices, null, 2), { name: `${appFolder}/devices.json` });

      const appSubscribers = (backup.subscribers || []).filter(s => s.appId === app.id);
      archive.append(JSON.stringify(appSubscribers, null, 2), { name: `${appFolder}/subscribers.json` });
      if (appSubscribers.length > 0) {
        const csvRows = ["Email,SubscribedAt,IP", ...appSubscribers.map(s => `"${s.email}","${s.createdAt || ''}","${s.ip || ''}"`)].join("\n");
        archive.append(csvRows, { name: `${appFolder}/subscribers.csv` });
      }

      // Save custom HTML/CSS pages into web folder
      for (const page of (app.pages || [])) {
        const cleanSlug = (page.slug || "index").replace(/^\//, "").replace(/[^a-zA-Z0-9._-]/g, "_") || "index";
        
        // Save standalone HTML
        if (page.html || page.content) {
          archive.append(String(page.html || page.content || ""), { name: `${appFolder}/web/${cleanSlug}.html` });
        }
        // Save CSS if separate
        if (page.css) {
          archive.append(String(page.css), { name: `${appFolder}/web/${cleanSlug}.css` });
        }
        // Save JS if separate
        if (page.js) {
          archive.append(String(page.js), { name: `${appFolder}/web/${cleanSlug}.js` });
        }

        // Full bundled standalone page (with styles and scripts injected)
        const fullBundled = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${page.title || app.name || "App Page"}</title>
  ${page.css ? `<style>\n${page.css}\n</style>` : ''}
</head>
<body>
  ${page.html || page.content || ''}
  ${page.js ? `<script>\n${page.js}\n</script>` : ''}
</body>
</html>`;
        archive.append(fullBundled, { name: `${appFolder}/full-pages/${cleanSlug}.standalone.html` });
      }
    }

    archive.finalize();
  } catch (err) {
    console.error("ZIP backup fatal error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to create apps ZIP backup: " + err.message });
    }
  }
});

app.post("/api/apps/restore", requireAuth, (req, res) => {
  try {
    const { backup, mode = "merge" } = req.body;
    if (!backup) return res.status(400).json({ error: "No backup payload provided" });
    const result = appsEngine.importBackup(backup, mode);
    res.json({ success: true, message: "Apps data restored successfully", result });
  } catch (err) {
    res.status(500).json({ error: "Failed to restore apps backup: " + err.message });
  }
});

app.get("/api/notes", requireAuth, (req, res) => {
  const notes = notesEngine.getNotes().filter(n => !n.isVaulted);
  res.json({ success: true, notes });
});

app.get("/api/notes/vault", requireAuth, (req, res) => {
  if (!verifyVaultToken(req)) return res.status(401).json({ error: "Unauthorized vault access" });
  const notes = notesEngine.getNotes().filter(n => n.isVaulted);
  res.json({ success: true, notes });
});

app.post("/api/notes", requireAuth, (req, res) => {
  const { title, content, tags, isPinned, linkedFiles, isVaulted } = req.body;
  if (isVaulted && !verifyVaultToken(req)) return res.status(401).json({ error: "Unauthorized vault access" });
  const newNote = notesEngine.createNote(title, content, tags, isPinned, linkedFiles, isVaulted);
  res.json({ success: true, note: newNote });
});

app.put("/api/notes/:id", requireAuth, (req, res) => {
  const { title, content, tags, isPinned, linkedFiles, isVaulted } = req.body;
  const allNotes = notesEngine.getNotes();
  const existingNote = allNotes.find(n => n.id === req.params.id);
  if (!existingNote) return res.status(404).json({ success: false, error: "Note not found" });
  
  if (existingNote.isVaulted || (isVaulted && !existingNote.isVaulted)) {
    if (!verifyVaultToken(req)) return res.status(401).json({ error: "Unauthorized vault access" });
  }
  
  const updatedNote = notesEngine.updateNote(req.params.id, title, content, tags, isPinned, linkedFiles, isVaulted);
  res.json({ success: true, note: updatedNote });
});

app.delete("/api/notes/:id", requireAuth, (req, res) => {
  const allNotes = notesEngine.getNotes();
  const existingNote = allNotes.find(n => n.id === req.params.id);
  if (!existingNote) return res.status(404).json({ success: false, error: "Note not found" });
  
  if (existingNote.isVaulted && !verifyVaultToken(req)) {
    return res.status(401).json({ error: "Unauthorized vault access" });
  }
  
  const success = notesEngine.deleteNote(req.params.id);
  res.json({ success: true });
});

// =====================
// PASSWORDS API
// =====================

app.get("/api/passwords", requireAuth, (req, res) => {
  if (!verifyVaultToken(req)) return res.status(401).json({ error: "Unauthorized vault access" });
  const passwords = passwordsEngine.getPasswords();
  res.json({ success: true, passwords });
});

app.post("/api/passwords", requireAuth, (req, res) => {
  if (!verifyVaultToken(req)) return res.status(401).json({ error: "Unauthorized vault access" });
  const { title, username, password, website, notes, totpSecret, type, category, customFields, favorite } = req.body;
  const newEntry = passwordsEngine.createPassword(title, username, password, website, notes, totpSecret, type, category, customFields, favorite);
  res.json({ success: true, password: newEntry });
});

app.put("/api/passwords/:id", requireAuth, (req, res) => {
  if (!verifyVaultToken(req)) return res.status(401).json({ error: "Unauthorized vault access" });
  const { title, username, password, website, notes, totpSecret, type, category, customFields, favorite } = req.body;
  const updatedEntry = passwordsEngine.updatePassword(req.params.id, title, username, password, website, notes, totpSecret, type, category, customFields, favorite);
  if (!updatedEntry) return res.status(404).json({ success: false, error: "Password not found" });
  res.json({ success: true, password: updatedEntry });
});

app.delete("/api/passwords/:id", requireAuth, (req, res) => {
  if (!verifyVaultToken(req)) return res.status(401).json({ error: "Unauthorized vault access" });
  const success = passwordsEngine.deletePassword(req.params.id);
  if (!success) return res.status(404).json({ success: false, error: "Password not found" });
  res.json({ success: true });
});

app.post("/api/passwords/bulk-delete", requireAuth, (req, res) => {
  if (!verifyVaultToken(req)) return res.status(401).json({ error: "Unauthorized vault access" });
  const { ids } = req.body;
  if (!Array.isArray(ids)) return res.status(400).json({ error: "Invalid payload, expected array of ids" });
  const success = passwordsEngine.bulkDelete(ids);
  res.json({ success });
});

app.post("/api/passwords/:id/restore", requireAuth, (req, res) => {
  if (!verifyVaultToken(req)) return res.status(401).json({ error: "Unauthorized vault access" });
  const success = passwordsEngine.restorePassword(req.params.id);
  res.json({ success });
});

app.post("/api/passwords/bulk-restore", requireAuth, (req, res) => {
  if (!verifyVaultToken(req)) return res.status(401).json({ error: "Unauthorized vault access" });
  const { ids } = req.body;
  const success = passwordsEngine.bulkRestore(ids);
  res.json({ success });
});

app.delete("/api/passwords/:id/permanent", requireAuth, (req, res) => {
  if (!verifyVaultToken(req)) return res.status(401).json({ error: "Unauthorized vault access" });
  const success = passwordsEngine.permanentDelete(req.params.id);
  res.json({ success });
});

app.post("/api/passwords/bulk-permanent", requireAuth, (req, res) => {
  if (!verifyVaultToken(req)) return res.status(401).json({ error: "Unauthorized vault access" });
  const { ids } = req.body;
  const success = passwordsEngine.bulkPermanentDelete(ids);
  res.json({ success });
});

// =====================
// FORMS API
// =====================

// Public endpoint for submitting forms
const formsUpload = multer();
app.post("/api/forms/submit/:projectId", formsUpload.none(), (req, res) => {
  const { projectId } = req.params;
  
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  
  // Use body directly (already parsed by express body parsers)
  const payload = req.body;
  console.log("Form submit received:");
  console.log("Headers:", req.headers);
  console.log("Body:", req.body);
  if (!payload || Object.keys(payload).length === 0) {
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.status(400).json({ error: "Empty form submission" });
    }
    return res.status(400).send("Empty form submission");
  }

  const result = formsEngine.recordSubmission(projectId, payload, ip);
  
  if (result.success) {
    const project = deploymentEngine.getProject(projectId);
    const projectName = project ? project.name : projectId;
    const submitterEmail = payload.email || payload.Email || payload.EMAIL || null;
    const submitterName  = payload.name  || payload.Name  || payload.NAME  || 'there';
    const timestamp      = new Date().toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' });

    // Build field rows helper
    const fieldRows = Object.entries(payload)
      .map(([k, v]) => `
        <tr>
          <td style="padding:12px 16px;font-size:13px;font-weight:600;color:#64748b;text-transform:uppercase;letter-spacing:0.05em;border-bottom:1px solid #f1f5f9;white-space:nowrap;width:30%">${k}</td>
          <td style="padding:12px 16px;font-size:14px;color:#0f172a;border-bottom:1px solid #f1f5f9;word-break:break-word">${v}</td>
        </tr>`).join('');

    // ── 1. ADMIN NOTIFICATION EMAIL ─────────────────────────────────────────
    const adminHtml = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>New Form Submission</title></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;padding:48px 16px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">

        <!-- Header -->
        <tr><td style="background:linear-gradient(135deg,#6366f1 0%,#8b5cf6 100%);border-radius:16px 16px 0 0;padding:36px 40px;text-align:center;">
          <div style="display:inline-block;background:rgba(255,255,255,0.2);border-radius:50%;width:56px;height:56px;line-height:56px;font-size:28px;margin-bottom:16px;">📝</div>
          <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:800;letter-spacing:-0.3px;">New Form Submission</h1>
          <p style="margin:6px 0 0;color:rgba(255,255,255,0.8);font-size:14px;">${projectName}</p>
        </td></tr>

        <!-- Body -->
        <tr><td style="background:#ffffff;padding:36px 40px;">
          <p style="margin:0 0 24px;font-size:15px;color:#475569;line-height:1.6;">
            A new message has been submitted through your <strong style="color:#0f172a">${projectName}</strong> contact form.
          </p>

          <!-- Fields table -->
          <table width="100%" cellpadding="0" cellspacing="0" style="border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;">
            <thead>
              <tr style="background:#f8fafc;">
                <th style="padding:10px 16px;text-align:left;font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.08em;border-bottom:1px solid #e2e8f0;">Field</th>
                <th style="padding:10px 16px;text-align:left;font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.08em;border-bottom:1px solid #e2e8f0;">Value</th>
              </tr>
            </thead>
            <tbody>${fieldRows}</tbody>
          </table>

          <!-- Meta info -->
          <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:24px;background:#f8fafc;border-radius:12px;padding:16px;border:1px solid #e2e8f0;">
            <tr>
              <td style="padding:6px 16px;font-size:13px;color:#64748b;">🕐 <strong>Received:</strong> ${timestamp}</td>
            </tr>
          </table>

          <!-- CTA -->
          <div style="text-align:center;margin-top:32px;">
            <a href="https://storage.lootops.me/deployments/${projectId}" style="display:inline-block;background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;padding:14px 32px;border-radius:10px;">View in Dashboard →</a>
          </div>
        </td></tr>

        <!-- Footer -->
        <tr><td style="background:#f8fafc;border-radius:0 0 16px 16px;padding:20px 40px;text-align:center;border-top:1px solid #e2e8f0;">
          <p style="margin:0;font-size:12px;color:#94a3b8;">This notification was sent by <strong>LootOps</strong> · <a href="https://storage.lootops.me" style="color:#6366f1;text-decoration:none;">storage.lootops.me</a></p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body></html>`;

    sendSystemAlertEmail("New Form Submission — " + projectName, adminHtml, "📝", "form_submit");

    // ── 2. SUBMITTER CONFIRMATION EMAIL ─────────────────────────────────────
    if (transporter && submitterEmail) {
      const confirmHtml = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>We got your message!</title></head>
<body style="margin:0;padding:0;background:#f0fdf4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0fdf4;padding:48px 16px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">

        <!-- Header -->
        <tr><td style="background:linear-gradient(135deg,#16a34a 0%,#059669 100%);border-radius:16px 16px 0 0;padding:40px;text-align:center;">
          <div style="display:inline-flex;align-items:center;justify-content:center;background:rgba(255,255,255,0.25);border-radius:50%;width:72px;height:72px;font-size:36px;margin-bottom:20px;">✅</div>
          <h1 style="margin:0;color:#ffffff;font-size:26px;font-weight:800;">Message Received!</h1>
          <p style="margin:8px 0 0;color:rgba(255,255,255,0.85);font-size:15px;">Thanks for getting in touch with us</p>
        </td></tr>

        <!-- Body -->
        <tr><td style="background:#ffffff;padding:40px;">
          <p style="margin:0 0 20px;font-size:16px;color:#0f172a;font-weight:600;">Hi ${submitterName} 👋</p>
          <p style="margin:0 0 24px;font-size:15px;color:#475569;line-height:1.7;">
            Thank you for reaching out! We've received your message and our team will get back to you as soon as possible.
          </p>

          <!-- Submission summary -->
          <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:24px;margin-bottom:28px;">
            <p style="margin:0 0 16px;font-size:12px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.08em;">📋 Your submission summary</p>
            <table width="100%" cellpadding="0" cellspacing="0">
              ${Object.entries(payload).map(([k,v]) => `
              <tr>
                <td style="padding:8px 0;font-size:13px;font-weight:600;color:#166534;width:35%;vertical-align:top">${k}</td>
                <td style="padding:8px 0;font-size:14px;color:#0f172a;word-break:break-word">${v}</td>
              </tr>`).join('')}
            </table>
          </div>

          <p style="margin:0;font-size:14px;color:#64748b;line-height:1.6;">
            In the meantime, feel free to browse our website. We typically respond within <strong style="color:#0f172a">24–48 hours</strong>.
          </p>
        </td></tr>

        <!-- Footer -->
        <tr><td style="background:#f8fafc;border-radius:0 0 16px 16px;padding:24px 40px;text-align:center;border-top:1px solid #e2e8f0;">
          <p style="margin:0 0 6px;font-size:13px;color:#475569;">This confirmation was sent by <strong>${projectName}</strong></p>
          <p style="margin:0;font-size:12px;color:#94a3b8;">Powered by <a href="https://storage.lootops.me" style="color:#16a34a;text-decoration:none;font-weight:600;">LootOps</a></p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body></html>`;

      transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: submitterEmail,
        subject: `✅ We received your message — ${projectName}`,
        html: confirmHtml
      }, (err) => {
        if (err) console.error('[Forms] Failed to send confirmation email:', err.message);
        else console.log(`[Forms] Confirmation email sent to ${submitterEmail}`);
      });
    }


    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.json({ success: true, redirectUrl: result.redirectUrl });
    }
    if (result.redirectUrl) {
      return res.redirect(result.redirectUrl);
    } else {
      return res.status(200).send("Form submitted successfully!");
    }
  } else {
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.status(500).json({ error: "Failed to submit form" });
    }
    return res.status(500).send("Failed to submit form");
  }
});

// Authenticated endpoint to read forms
app.get("/api/deployments/forms/:id", requireAuth, requireProjectAccess, (req, res) => {
  const forms = formsEngine.readForms(req.params.id);
  res.json({ success: true, forms });
});

// Authenticated endpoint to delete a single form submission
app.delete("/api/deployments/forms/:projectId/:submissionId", requireAuth, requireProjectAccess, (req, res) => {
  const { projectId, submissionId } = req.params;
  const result = formsEngine.deleteSubmission(projectId, submissionId);
  if (result.success) {
    res.json({ success: true });
  } else {
    res.status(404).json({ error: result.error });
  }
});

app.get("/api/deployments/projects", requireAuth, (req, res) => {
  const allProjects = deploymentEngine.readProjects();
  const isAdmin = req.user && (req.user.role === "super_admin" || req.user.role === "admin");
  if (isAdmin && req.query.mine !== "true") {
    return res.json(allProjects);
  }
  const userEmail = (req.user?.email || "").toLowerCase();
  const userUid = req.user?.uid;
  const filtered = allProjects.filter(p => {
    const pOwner = (p.owner || "").toLowerCase();
    return (pOwner && pOwner === userEmail) || (p.ownerId && p.ownerId === userUid);
  });
  res.json(filtered);
});

app.get("/api/deployments/metrics/:id", requireAuth, requireProjectAccess, (req, res) => {
  const project = deploymentEngine.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found" });

  if (project.framework === "docker" || project.framework === "docker-compose") {
    // Docker stats (Wait for 1 output line)
    exec(`docker stats --no-stream --format "{{.CPUPerc}}|{{.MemUsage}}" storage-project-${project.id}`, (err, stdout) => {
      if (err || !stdout.trim()) return res.json({ cpu: "0%", ram: "0MB" });
      const [cpu, mem] = stdout.trim().split("|");
      res.json({ cpu, ram: mem ? mem.split(" / ")[0] : "0MB" });
    });
  } else {
    // PM2 stats
    exec(`pm2 jlist`, (err, stdout) => {
      if (err) return res.json({ cpu: "0%", ram: "0MB" });
      try {
        const list = JSON.parse(stdout);
        const proc = list.find(p => p.name === project.id);
        if (proc && proc.monit) {
          const cpu = proc.monit.cpu + "%";
          const ram = (proc.monit.memory / 1024 / 1024).toFixed(1) + "MB";
          return res.json({ cpu, ram });
        }
        res.json({ cpu: "0%", ram: "0MB" });
      } catch(e) {
        res.json({ cpu: "0%", ram: "0MB" });
      }
    });
  }
});

app.get("/api/deployments/tunnel-cname", requireAuth, (req, res) => {
  res.json({ cname: cloudflareManager.getTunnelCname() });
});

app.get("/api/deployments/check-port", requireAuth, async (req, res) => {
  const { port } = req.query;
  if (!port) return res.status(400).json({ error: "Port is required" });
  
  const isFree = await deploymentEngine.checkPortAvailability(Number(port));
  res.json({ success: true, free: isFree, port: Number(port) });
});

app.get("/api/deployments/icon/:id", (req, res) => {
  try {
    const project = deploymentEngine.getProject(req.params.id);
    if (!project) return res.status(404).send("Project not found");

    // 1. Explicit logo or icon URL set in project
    if (project.logo || project.icon) {
      return res.redirect(project.logo || project.icon);
    }

    // 2. Discover local favicon or logo file inside project directory
    const projectDir = path.join(deploymentEngine.APPS_DIR, project.id);
    if (fs.existsSync(projectDir)) {
      const candidates = [
        // Public assets
        "public/favicon.ico", "public/favicon.png", "public/favicon.svg", "public/favicon.webp",
        "public/logo.png", "public/logo.svg", "public/logo.webp",
        "public/icon.png", "public/icon.svg", "public/icon.webp", "public/icon.ico",
        "public/apple-touch-icon.png", "public/apple-touch-icon-precomposed.png",
        // Next.js App directory icons
        "src/app/icon.png", "src/app/icon.svg", "src/app/favicon.ico",
        "app/icon.png", "app/icon.svg", "app/favicon.ico",
        // Root icons
        "favicon.ico", "favicon.png", "favicon.svg", "favicon.webp",
        "logo.png", "logo.svg", "logo.webp", "icon.png", "icon.svg",
        // Assets folder
        "assets/favicon.ico", "assets/favicon.png", "assets/logo.png", "assets/icon.png",
        "public/assets/favicon.ico", "public/assets/logo.png", "public/assets/icon.png"
      ];

      for (const rel of candidates) {
        const fullPath = path.join(projectDir, rel);
        if (fs.existsSync(fullPath)) {
          try {
            const stat = fs.statSync(fullPath);
            if (stat.isFile() && stat.size > 0) {
              res.setHeader("Cache-Control", "public, max-age=86400");
              return res.sendFile(path.resolve(fullPath));
            }
          } catch (e) {}
        }
      }
    }

    // 3. Fallback: if project has an assigned domain, redirect to Google Favicon Service
    if (project.domains && project.domains.length > 0 && project.domains[0]) {
      const domain = project.domains[0].trim();
      if (domain) {
        res.setHeader("Cache-Control", "public, max-age=86400");
        return res.redirect(302, `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128`);
      }
    }

    return res.status(404).send("No icon found");
  } catch (err) {
    return res.status(500).send("Error fetching project icon");
  }
});

app.get("/api/deployments/:id", requireAuth, requireProjectAccess, (req, res) => {
  const project = deploymentEngine.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found" });
  res.json({ success: true, project });
});

app.get("/api/deployments/files/:id", requireAuth, requireProjectAccess, (req, res) => {
  const project = deploymentEngine.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found" });

  const projectDir = path.join(deploymentEngine.APPS_DIR, project.id);
  if (!fs.existsSync(projectDir)) return res.json({ files: [] });

  const walk = (dir) => {
    let results = [];
    const list = fs.readdirSync(dir);
    list.forEach(file => {
      if (file === "node_modules" || file === ".git" || file === ".next") return;
      const fullPath = path.join(dir, file);
      const stat = fs.statSync(fullPath);
      const relPath = fullPath.replace(projectDir, '').replace(/\\/g, '/');
      if (stat && stat.isDirectory()) {
        results.push({
          name: file,
          type: 'directory',
          path: relPath,
          children: walk(fullPath)
        });
      } else {
        results.push({
          name: file,
          type: 'file',
          path: relPath
        });
      }
    });
    return results;
  };
  
  try {
    const files = walk(projectDir);
    res.json({ success: true, files });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/deployments/file/:id", requireAuth, requireProjectAccess, (req, res) => {
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: "Path required" });

  const projectDir = path.join(deploymentEngine.APPS_DIR, req.params.id);
  const targetPath = path.join(projectDir, filePath.replace(/^\//, ''));

  if (!targetPath.startsWith(projectDir)) return res.status(403).json({ error: "Access denied" });
  if (!fs.existsSync(targetPath)) return res.status(404).json({ error: "File not found" });

  const ext = path.extname(targetPath).toLowerCase();
  const isImage = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico'].includes(ext);

  if (isImage) {
    const content = fs.readFileSync(targetPath, "base64");
    return res.json({ success: true, content, isImage: true });
  }

  const content = fs.readFileSync(targetPath, "utf8");
  res.json({ success: true, content });
});

app.post("/api/deployments/file/:id", requireAuth, requireProjectAccess, (req, res) => {
  const filePath = req.body.path;
  const content = req.body.content;
  if (!filePath || content === undefined) return res.status(400).json({ error: "Path and content required" });

  const projectDir = path.join(deploymentEngine.APPS_DIR, req.params.id);
  const targetPath = path.resolve(projectDir, filePath.replace(/^[\/\\]+/, ''));

  if (!targetPath.startsWith(projectDir)) return res.status(403).json({ error: "Access denied" });
  
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content, "utf8");

  const project = deploymentEngine.getProject(req.params.id);
  if (project && project.repository === "raw" && filePath.replace(/^[\/\\]+/, '') === "index.html") {
    deploymentEngine.updateProject(req.params.id, { rawContent: content });
  }

  res.json({ success: true });
});

// Create new file
app.post("/api/deployments/create-file/:id", requireAuth, requireProjectAccess, (req, res) => {
  const filePath = req.body.path;
  const content = req.body.content !== undefined ? req.body.content : "";
  if (!filePath) return res.status(400).json({ error: "File path required" });

  const projectDir = path.join(deploymentEngine.APPS_DIR, req.params.id);
  const cleanPath = filePath.replace(/^[\/\\]+/, '');
  const targetPath = path.resolve(projectDir, cleanPath);

  if (!targetPath.startsWith(projectDir)) return res.status(403).json({ error: "Access denied" });
  if (fs.existsSync(targetPath)) return res.status(400).json({ error: "File already exists at this path" });

  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content, "utf8");
    res.json({ success: true, path: cleanPath.replace(/\\/g, '/') });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create new folder
app.post("/api/deployments/create-folder/:id", requireAuth, requireProjectAccess, (req, res) => {
  const folderPath = req.body.path;
  if (!folderPath) return res.status(400).json({ error: "Folder path required" });

  const projectDir = path.join(deploymentEngine.APPS_DIR, req.params.id);
  const cleanPath = folderPath.replace(/^[\/\\]+/, '');
  const targetPath = path.resolve(projectDir, cleanPath);

  if (!targetPath.startsWith(projectDir)) return res.status(403).json({ error: "Access denied" });
  if (fs.existsSync(targetPath)) return res.status(400).json({ error: "Folder or file already exists at this path" });

  try {
    fs.mkdirSync(targetPath, { recursive: true });
    res.json({ success: true, path: cleanPath.replace(/\\/g, '/') });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete file or folder
app.post("/api/deployments/delete-path/:id", requireAuth, requireProjectAccess, (req, res) => {
  const itemPath = req.body.path || req.query.path;
  if (!itemPath) return res.status(400).json({ error: "Path required" });

  const projectDir = path.join(deploymentEngine.APPS_DIR, req.params.id);
  const cleanPath = itemPath.replace(/^[\/\\]+/, '');
  const targetPath = path.resolve(projectDir, cleanPath);

  if (!targetPath.startsWith(projectDir) || targetPath === projectDir) {
    return res.status(403).json({ error: "Cannot delete project root" });
  }
  if (!fs.existsSync(targetPath)) {
    return res.status(404).json({ error: "Item not found" });
  }

  try {
    fs.rmSync(targetPath, { recursive: true, force: true });
    res.json({ success: true, message: "Deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rename file or folder
app.post("/api/deployments/rename-path/:id", requireAuth, requireProjectAccess, (req, res) => {
  const { oldPath, newPath } = req.body;
  if (!oldPath || !newPath) return res.status(400).json({ error: "oldPath and newPath required" });

  const projectDir = path.join(deploymentEngine.APPS_DIR, req.params.id);
  const cleanOld = oldPath.replace(/^[\/\\]+/, '');
  const cleanNew = newPath.replace(/^[\/\\]+/, '');

  const oldTargetPath = path.resolve(projectDir, cleanOld);
  const newTargetPath = path.resolve(projectDir, cleanNew);

  if (!oldTargetPath.startsWith(projectDir) || oldTargetPath === projectDir ||
      !newTargetPath.startsWith(projectDir) || newTargetPath === projectDir) {
    return res.status(403).json({ error: "Access denied" });
  }
  if (!fs.existsSync(oldTargetPath)) {
    return res.status(404).json({ error: "Original file/folder not found" });
  }
  if (fs.existsSync(newTargetPath)) {
    return res.status(400).json({ error: "Destination already exists" });
  }

  try {
    fs.mkdirSync(path.dirname(newTargetPath), { recursive: true });
    fs.renameSync(oldTargetPath, newTargetPath);
    res.json({ success: true, path: cleanNew.replace(/\\/g, '/') });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const uploadDeployIDE = multer({ storage: multer.memoryStorage(), limits: { fileSize: 500 * 1024 * 1024 } });

// Upload file directly into project folder
app.post("/api/deployments/upload-file/:id", requireAuth, requireProjectAccess, uploadDeployIDE.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  const folderPath = (req.body.folder || "").replace(/^[\/\\]+/, '');
  const fileName = req.file.originalname;

  const projectDir = path.join(deploymentEngine.APPS_DIR, req.params.id);
  const targetDir = path.resolve(projectDir, folderPath);
  const targetPath = path.resolve(targetDir, fileName);

  if (!targetPath.startsWith(projectDir)) return res.status(403).json({ error: "Access denied" });

  try {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(targetPath, req.file.buffer);
    res.json({ success: true, path: path.relative(projectDir, targetPath).replace(/\\/g, '/') });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/deployments/commit/:id", requireAuth, requireProjectAccess, async (req, res) => {
  const { path: filePath, content, message } = req.body;
  if (!filePath || content === undefined || !message) return res.status(400).json({ error: "Path, content, and message required" });

  const project = deploymentEngine.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found" });

  const projectDir = path.join(deploymentEngine.APPS_DIR, req.params.id);
  const targetPath = path.join(projectDir, filePath.replace(/^\//, ''));

  if (!targetPath.startsWith(projectDir)) return res.status(403).json({ error: "Access denied" });
  if (!fs.existsSync(projectDir)) return res.status(404).json({ error: "Project files not found locally" });

  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content, "utf8");

    const exec = require('child_process').exec;
    const execute = (cmd) => new Promise((resolve, reject) => {
      exec(cmd, { cwd: projectDir }, (err, stdout, stderr) => {
        if (err) reject(new Error(stderr || stdout || err.message));
        else resolve(stdout);
      });
    });

    const githubIntegrations = require('./github_integrations');
    const token = githubIntegrations.getGithubToken();
    let remoteUrl = project.repository;

    if (!fs.existsSync(path.join(projectDir, ".git"))) {
      await execute(`git init -b ${project.branch || "main"}`).catch(() => {});
    }

    if (token && remoteUrl && remoteUrl.includes("github.com")) {
      const cleanRepo = remoteUrl.replace(/^https?:\/\/([^@]+@)?github\.com\//, "");
      remoteUrl = `https://${token}@github.com/${cleanRepo}`;
      await execute(`git remote set-url origin ${remoteUrl}`).catch(async () => {
        await execute(`git remote add origin ${remoteUrl}`).catch(() => {});
      });
    }

    await execute(`git add "${filePath.replace(/^\//, '')}"`);
    
    const status = await execute(`git status --porcelain`);
    if (status.trim().length > 0) {
      await execute(`git config user.email "lootops@example.com"`);
      await execute(`git config user.name "LootOps Editor"`);
      
      const safeMessage = (message || "Update file").replace(/"/g, '\\"');
      await execute(`git commit -m "${safeMessage}"`);
      await execute(`git push origin ${project.branch || "main"}`);
    }

    res.json({ success: true, message: "Committed and pushed successfully" });
  } catch (err) {
    console.error("Git commit error:", err);
    res.status(500).json({ error: err.message || "Failed to commit and push" });
  }
});


app.post("/api/deployments/projects", requireAuth, (req, res) => {
  // Sanitize domains if provided
  if (req.body.domains && Array.isArray(req.body.domains)) {
    req.body.domains = req.body.domains.map(d => 
      typeof d === 'string' ? d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim() : d
    ).filter(Boolean);

    // Automatically transfer domains from previous projects / apps
    for (const domain of req.body.domains) {
      const dLower = domain.toLowerCase();
      // Remove from existing projects
      const allProjects = deploymentEngine.readProjects();
      for (const otherProj of allProjects) {
        if (Array.isArray(otherProj.domains) && otherProj.domains.some(d => d && d.toLowerCase() === dLower)) {
          const updatedOtherDomains = otherProj.domains.filter(d => d && d.toLowerCase() !== dLower);
          deploymentEngine.updateProject(otherProj.id, { domains: updatedOtherDomains });
          console.log(`[Domain Transfer] Removed domain '${domain}' from project '${otherProj.name}' on new project creation`);
        }
      }
      // Remove from existing apps
      try {
        const apps = appsEngine.getApps();
        for (const app of apps) {
          const appFull = `${(app.subdomain || '').toLowerCase()}.${(app.baseDomain || 'lootops.me').toLowerCase()}`;
          if (appFull === dLower) {
            appsEngine.updateApp(app.id, { subdomain: `${app.subdomain}-transferred-${Date.now().toString().slice(-4)}` });
          } else if (app.customDomain && app.customDomain.toLowerCase() === dLower) {
            appsEngine.updateApp(app.id, { customDomain: "" });
          }
        }
      } catch (e) {}
    }
  }

  const projectData = {
    ...req.body,
    owner: req.user?.email || null,
    ownerId: req.user?.uid || null
  };
  const project = deploymentEngine.createProject(projectData);

  // Automatically trigger deployment immediately upon creation so it sits deployed
  if (project && (project.repository || project.rawContent)) {
    deploymentEngine.deployProject(project.id).then(() => {
      sendSystemAlertEmail(`Deploy Succeeded: ${project.name}`, `Your project has successfully been built and deployed to production.`, "✅");
    }).catch(e => {
      sendSystemAlertEmail(`Deploy Failed: ${project.name}`, `Your project deployment failed with error:<br><br><code>${e.message}</code>`, "❌");
      console.error(`[Auto-Deploy] Project ${project.name} (${project.id}) initial deployment failed:`, e.message);
    });
  }

  res.json({ success: true, project: deploymentEngine.getProject(project.id) || project });
});

app.post("/api/deployments/projects/:id", requireAuth, requireProjectAccess, async (req, res) => {
  // Only admins can change project owner
  if (req.body.owner !== undefined || req.body.ownerId !== undefined) {
    const isAdmin = req.user && (req.user.role === "super_admin" || req.user.role === "admin");
    if (!isAdmin) {
      delete req.body.owner;
      delete req.body.ownerId;
    }
  }
  // Sanitize domains if provided
  if (req.body.domains && Array.isArray(req.body.domains)) {
    req.body.domains = req.body.domains.map(d => 
      typeof d === 'string' ? d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim() : d
    ).filter(Boolean);
  }

  const oldProject = deploymentEngine.getProject(req.params.id);
  const project = deploymentEngine.updateProject(req.params.id, req.body);
  
  // Calculate removed and added domains
  const oldDomains = oldProject?.domains || [];
  const newDomains = req.body.domains !== undefined ? req.body.domains : (project.domains || []);
  
  const removedDomains = oldDomains.filter(d => !newDomains.includes(d));
  const addedDomains = newDomains.filter(d => !oldDomains.includes(d));

  // For any newly added domains, automatically transfer from other projects or apps
  for (const domain of addedDomains) {
    const dLower = domain.toLowerCase();

    // 1. Remove from other deployment projects
    const allProjects = deploymentEngine.readProjects();
    for (const otherProj of allProjects) {
      if (otherProj.id !== req.params.id && Array.isArray(otherProj.domains) && otherProj.domains.some(d => d && d.toLowerCase() === dLower)) {
        const updatedOtherDomains = otherProj.domains.filter(d => d && d.toLowerCase() !== dLower);
        deploymentEngine.updateProject(otherProj.id, { domains: updatedOtherDomains });
        console.log(`[Domain Transfer] Removed domain '${domain}' from project '${otherProj.name}' (${otherProj.id})`);
      }
    }

    // 2. Remove from any App
    try {
      const apps = appsEngine.getApps();
      for (const app of apps) {
        const appFull = `${(app.subdomain || '').toLowerCase()}.${(app.baseDomain || 'lootops.me').toLowerCase()}`;
        if (appFull === dLower) {
          appsEngine.updateApp(app.id, { subdomain: `${app.subdomain}-transferred-${Date.now().toString().slice(-4)}` });
          console.log(`[Domain Transfer] Transferred subdomain '${domain}' from App '${app.name}'`);
        } else if (app.customDomain && app.customDomain.toLowerCase() === dLower) {
          appsEngine.updateApp(app.id, { customDomain: "" });
        }
      }
    } catch (appErr) {
      console.warn("Error checking apps for domain transfer:", appErr.message);
    }
  }

  // Remove deleted domains from Cloudflare
  for (const domain of removedDomains) {
    try {
      await cloudflareManager.deleteRoute(domain);
    } catch (e) {
      console.warn(`Failed to remove old Cloudflare route for ${domain}:`, e.message);
    }
  }

  // Add/Re-route domains to Cloudflare instantly if running
  if (project.status === 'running' && project.port) {
    const portChanged = oldProject?.port !== project.port;
    const domainsToUpdate = portChanged ? newDomains : addedDomains;
    
    for (const domain of domainsToUpdate) {
      try {
        await cloudflareManager.deleteRoute(domain).catch(() => {});
        await cloudflareManager.addRoute(domain, project.port);
      } catch (e) {
        console.warn(`Failed to instantly add/re-route Cloudflare route for ${domain}:`, e.message);
      }
    }
  }
  
  res.json({ success: true, project });
});

// Dedicated Domain Transfer Route
app.post("/api/deployments/transfer-domain", requireAuth, async (req, res) => {
  try {
    let { domain, targetProjectId } = req.body;
    if (!domain || !targetProjectId) {
      return res.status(400).json({ error: "domain and targetProjectId are required" });
    }
    const cleanDomain = domain.replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim().toLowerCase();
    const targetProject = deploymentEngine.getProject(targetProjectId);
    if (!targetProject) {
      return res.status(404).json({ error: "Target project not found" });
    }
    if (!checkProjectAccess(targetProject, req.user)) {
      return res.status(403).json({ error: "Access denied: you do not own the target deployment project." });
    }

    let previousOwner = null;

    // 1. Remove from other deployment projects
    const allProjects = deploymentEngine.readProjects();
    for (const otherProj of allProjects) {
      if (otherProj.id !== targetProjectId && Array.isArray(otherProj.domains) && otherProj.domains.some(d => d && d.toLowerCase() === cleanDomain)) {
        previousOwner = `Deployment '${otherProj.name || otherProj.id}'`;
        const updatedDomains = otherProj.domains.filter(d => d && d.toLowerCase() !== cleanDomain);
        deploymentEngine.updateProject(otherProj.id, { domains: updatedDomains });
        console.log(`[Domain Transfer] Removed '${cleanDomain}' from ${otherProj.name}`);
      }
    }

    // 2. Remove from Apps
    try {
      const apps = appsEngine.getApps();
      for (const a of apps) {
        const aFull = `${(a.subdomain || '').toLowerCase()}.${(a.baseDomain || 'lootops.me').toLowerCase()}`;
        if (aFull === cleanDomain || (a.customDomain && a.customDomain.toLowerCase() === cleanDomain)) {
          previousOwner = `App '${a.name || a.id}'`;
          if (aFull === cleanDomain) {
            appsEngine.updateApp(a.id, { subdomain: `${a.subdomain}-transferred-${Date.now().toString().slice(-4)}` });
          } else {
            appsEngine.updateApp(a.id, { customDomain: "" });
          }
          console.log(`[Domain Transfer] Transferred '${cleanDomain}' from App ${a.name}`);
        }
      }
    } catch (e) {}

    // 3. Add to target project
    const targetDomains = Array.isArray(targetProject.domains) ? [...targetProject.domains] : [];
    if (!targetDomains.some(d => d && d.toLowerCase() === cleanDomain)) {
      targetDomains.push(cleanDomain);
      deploymentEngine.updateProject(targetProjectId, { domains: targetDomains });
    }

    // 4. Update Cloudflare Route
    try {
      await cloudflareManager.deleteRoute(cleanDomain).catch(() => {});
      if (targetProject.status === 'running' && targetProject.port) {
        await cloudflareManager.addRoute(cleanDomain, targetProject.port);
      }
    } catch (cfErr) {
      console.warn("Could not re-route Cloudflare tunnel for transferred domain:", cfErr.message);
    }

    const updatedTargetProject = deploymentEngine.getProject(targetProjectId);
    res.json({
      success: true,
      message: previousOwner 
        ? `Domain '${cleanDomain}' successfully transferred from ${previousOwner} to '${targetProject.name}'!`
        : `Domain '${cleanDomain}' successfully added to '${targetProject.name}'!`,
      previousOwner,
      project: updatedTargetProject
    });
  } catch (err) {
    console.error("Domain transfer error:", err);
    res.status(500).json({ error: err.message || "Failed to transfer domain" });
  }
});

app.delete("/api/deployments/projects/:id", requireAuth, requireProjectAccess, async (req, res) => {
  try {
    const project = deploymentEngine.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    
    // Stop the project if running
    await deploymentEngine.stopProject(project.id);
    
    // Remove Cloudflare routes if it has domains
    if (project.domains && project.domains.length > 0) {
      for (const domain of project.domains) {
        try {
          await cloudflareManager.deleteRoute(domain);
        } catch (e) {
          console.warn(`Failed to remove Cloudflare route for ${domain}:`, e.message);
        }
      }
    }
    
    // Delete files
    const projectDir = path.join(deploymentEngine.APPS_DIR, project.id);
    if (fs.existsSync(projectDir)) {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
    
    const logFile = path.join(deploymentEngine.LOGS_DIR, `${project.id}.log`);
    if (fs.existsSync(logFile)) {
      fs.rmSync(logFile);
    }
    
    // Remove from projects.json
    deploymentEngine.deleteProject(project.id);
    
    res.json({ success: true });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/api/deployments/trigger/:id", requireAuth, requireProjectAccess, (req, res) => {
  const { id } = req.params;
  const project = deploymentEngine.getProject(id);
  // Trigger asynchronously
  deploymentEngine.deployProject(id).then(() => {
    sendSystemAlertEmail(`Deploy Succeeded: ${project.name}`, `Your project has successfully been built and deployed to production.`, "✅");
  }).catch(e => {
    sendSystemAlertEmail(`Deploy Failed: ${project.name}`, `Your project deployment failed with error:<br><br><code>${e.message}</code>`, "❌");
    console.error(e);
  });
  res.json({ success: true, message: "Deployment started" });
});

app.post("/api/deployments/stop/:id", requireAuth, requireProjectAccess, async (req, res) => {
  const { id } = req.params;
  await deploymentEngine.stopProject(id);
  res.json({ success: true, message: "Project stopped" });
});

// Sleep & Wake routes (Auto-Sleep / Wake-on-Request RAM Saver)
app.post("/api/deployments/sleep/:id", requireAuth, requireProjectAccess, async (req, res) => {
  try {
    const { id } = req.params;
    const project = deploymentEngine.getProject(id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    const updated = await sleepWakeManager.sleepProject(id, "Manual sleep from dashboard");
    res.json({ success: true, message: "Project put to sleep (0 MB RAM)", project: updated });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/api/deployments/wake/:id", requireAuth, requireProjectAccess, async (req, res) => {
  try {
    const { id } = req.params;
    const project = deploymentEngine.getProject(id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    const updated = await sleepWakeManager.wakeProject(id);
    res.json({ success: true, message: "Project awakened and running", project: updated });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/api/deployments/wake-status/:id", (req, res) => {
  try {
    const { id } = req.params;
    const project = deploymentEngine.getProject(id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    const isAwake = project.status === "running";
    res.json({ id, status: project.status, isAwake });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/deployments/auto-sleep/:id", requireAuth, requireProjectAccess, (req, res) => {
  try {
    const { id } = req.params;
    const { autoSleep, autoSleepMinutes } = req.body;
    const updates = {};
    if (typeof autoSleep === "boolean") updates.autoSleep = autoSleep;
    if (typeof autoSleepMinutes === "number" && autoSleepMinutes > 0) {
      updates.autoSleepMinutes = Math.round(autoSleepMinutes);
    }
    const updated = deploymentEngine.updateProject(id, updates);
    res.json({ success: true, project: updated });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/api/deployments/env/:id", requireAuth, requireProjectAccess, (req, res) => {
  const { id } = req.params;
  const project = deploymentEngine.updateProject(id, { env: req.body.env });
  res.json({ success: true, project });
});

app.post("/api/deployments/rollback/:id", requireAuth, requireProjectAccess, async (req, res) => {
  const { id } = req.params;
  try {
    await deploymentEngine.rollbackProject(id);
    res.json({ success: true, message: "Rollback completed" });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Global Deployment Settings & Bulk Actions
app.get("/api/deployments/global-settings", requireAuth, requireDeploymentAdmin, (req, res) => {
  res.json(deploymentEngine.readGlobalSettings());
});

app.post("/api/deployments/global-settings", requireAuth, requireDeploymentAdmin, async (req, res) => {
  const previous = deploymentEngine.readGlobalSettings();
  const updated = deploymentEngine.writeGlobalSettings(req.body);

  // If user disabled auto-sleep completely, wake all sleeping projects to keep them running 24/7
  if (previous.autoSleep !== false && req.body.autoSleep === false) {
    try {
      const sleepWakeManager = require('./sleep_wake_manager');
      await sleepWakeManager.wakeAllSleepingProjects();
    } catch (e) {
      console.warn("[SleepWakeManager] Failed to wake all projects after disabling auto-sleep:", e.message);
    }
  }

  res.json({ success: true, settings: updated });
});

app.post("/api/deployments/wake-all", requireAuth, requireDeploymentAdmin, async (req, res) => {
  try {
    const sleepWakeManager = require('./sleep_wake_manager');
    const result = await sleepWakeManager.wakeAllSleepingProjects();
    res.json({ success: true, ...result });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/api/deployments/sleep-all", requireAuth, requireDeploymentAdmin, async (req, res) => {
  try {
    const sleepWakeManager = require('./sleep_wake_manager');
    const result = await sleepWakeManager.sleepAllRunningProjects();
    res.json({ success: true, ...result });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/api/deployments/restart-all", requireAuth, requireDeploymentAdmin, async (req, res) => {
  try {
    const result = await deploymentEngine.restartAllRunningProjects();
    res.json({ success: true, ...result });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/api/deployments/stop-all", requireAuth, requireDeploymentAdmin, async (req, res) => {
  try {
    const result = await deploymentEngine.stopAllProjects();
    res.json({ success: true, ...result });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/api/deployments/clean-cache", requireAuth, requireDeploymentAdmin, async (req, res) => {
  try {
    const result = await deploymentEngine.cleanBuildCache();
    res.json({ success: true, ...result });
  } catch(e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

const uploadDeployMemory = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10000 * 1024 * 1024 } });

app.get("/api/deployments/export-backup", requireAuth, requireDeploymentAdmin, (req, res) => {
  const backup = deploymentEngine.exportAllProjectsBackup();
  res.setHeader("Content-Disposition", `attachment; filename="deployments_backup_${new Date().toISOString().split('T')[0]}.json"`);
  res.setHeader("Content-Type", "application/json");
  res.json(backup);
});

// ── EXPORT ZIP BACKUPS ───────────────────────────────────────────────────────
const handleExportAllZip = (req, res) => {
  try {
    const backup = deploymentEngine.exportAllProjectsBackup();
    const zipName = `lootops-all-deployments-full-archive-${new Date().toISOString().slice(0, 10)}.zip`;
    res.setHeader("Content-Disposition", `attachment; filename="${zipName}"`);
    res.setHeader("Content-Type", "application/zip");

    const zipOptions = { zlib: { level: 9 } };
    const archive = typeof archiver === "function" 
      ? archiver("zip", zipOptions) 
      : (archiver.ZipArchive ? new archiver.ZipArchive(zipOptions) : archiver.create("zip", zipOptions));

    archive.on("error", (err) => {
      console.error("Deployments ZIP error:", err);
      if (!res.headersSent) res.status(500).json({ error: "Failed to create deployments archive: " + err.message });
    });

    archive.pipe(res);

    // 1. Projects Manifest & Global Settings
    archive.append(JSON.stringify(backup, null, 2), { name: "projects_manifest.json" });
    archive.append(JSON.stringify(backup, null, 2), { name: "lootops-fleet-manifest.json" });
    archive.append(JSON.stringify(backup.globalSettings || {}, null, 2), { name: "global_settings.json" });

    // 2. Archive each project's directory, source files, HTML, raw files, configs
    for (const proj of (backup.projects || [])) {
      const projFolder = `projects/${(proj.name || proj.id).replace(/[^a-zA-Z0-9_-]/g, "_")}`;
      archive.append(JSON.stringify(proj, null, 2), { name: `${projFolder}/project_config.json` });

      if (proj.env && Object.keys(proj.env).length > 0) {
        const envStr = Object.entries(proj.env).map(([k, v]) => `${k}=${v}`).join("\n");
        archive.append(envStr, { name: `${projFolder}/.env.backup` });
      }

      if (proj.rawContent) {
        archive.append(String(proj.rawContent), { name: `${projFolder}/index.html` });
      }

      // Check physical files in APPS_DIR
      const physicalDir = path.join(deploymentEngine.APPS_DIR, proj.id);
      if (fs.existsSync(physicalDir) && fs.statSync(physicalDir).isDirectory()) {
        archive.directory(physicalDir, `${projFolder}/src`, (entry) => {
          if (entry.name.includes("node_modules") || entry.name.includes(".git") || entry.name.includes(".next/cache") || entry.name.includes(".next\\cache")) {
            return false;
          }
          return entry;
        });
      }
    }

    archive.finalize();
  } catch (err) {
    console.error("Deployments ZIP fatal error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to create deployments ZIP archive: " + err.message });
    }
  }
};

const handleExportSingleZip = (req, res) => {
  try {
    const project = deploymentEngine.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });

    const safeName = (project.name || project.id).replace(/[^a-zA-Z0-9_-]/g, "_").toLowerCase();
    const zipName = `${safeName}-full-backup-${new Date().toISOString().slice(0, 10)}.zip`;
    res.setHeader("Content-Disposition", `attachment; filename="${zipName}"`);
    res.setHeader("Content-Type", "application/zip");

    const zipOptions = { zlib: { level: 9 } };
    const archive = typeof archiver === "function" 
      ? archiver("zip", zipOptions) 
      : (archiver.ZipArchive ? new archiver.ZipArchive(zipOptions) : archiver.create("zip", zipOptions));

    archive.on("error", (err) => {
      console.error("Project backup ZIP error:", err);
      if (!res.headersSent) res.status(500).json({ error: "Failed to create project backup: " + err.message });
    });

    archive.pipe(res);

    // 1. Config manifest
    const manifest = {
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
    archive.append(JSON.stringify(manifest, null, 2), { name: "project_config.json" });
    archive.append(JSON.stringify(manifest, null, 2), { name: "lootops-manifest.json" });

    // 2. Env vars backup
    if (project.env && Object.keys(project.env).length > 0) {
      const envStr = Object.entries(project.env).map(([k, v]) => `${k}=${v}`).join("\n");
      archive.append(envStr, { name: ".env.backup" });
    }

    // 3. Raw HTML
    if (project.rawContent) {
      archive.append(String(project.rawContent), { name: "index.html" });
    }

    // 4. Source code directory
    const physicalDir = path.join(deploymentEngine.APPS_DIR, project.id);
    if (fs.existsSync(physicalDir) && fs.statSync(physicalDir).isDirectory()) {
      archive.directory(physicalDir, "source", (entry) => {
        if (entry.name.includes("node_modules") || entry.name.includes(".git") || entry.name.includes(".next/cache") || entry.name.includes(".next\\cache")) {
          return false;
        }
        return entry;
      });
    }

    // 5. Readme
    const readmeContent = `LootOps Deployment Full Backup
================================
Project: ${project.name}
Framework: ${project.framework || "static"}
Repository: ${project.repository}
Branch: ${project.branch || "main"}
Domains: ${(project.domains || []).join(", ") || "None"}
Exported: ${new Date().toUTCString()}

This archive contains full deployment configuration and source code.
To restore: Upload this .zip in LootOps Deployments -> Restore / Deploy from Backup.
`;
    archive.append(readmeContent, { name: "README_BACKUP.txt" });

    archive.finalize();
  } catch (err) {
    console.error("Single project backup fatal error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to export project backup: " + err.message });
    }
  }
};

// Explicit route registrations for fleet archive
app.get("/api/deployments/export-zip", requireAuth, requireDeploymentAdmin, handleExportAllZip);
app.get("/api/deployments/backup/zip", requireAuth, requireDeploymentAdmin, handleExportAllZip);
app.get("/api/deployments/fleet-backup.zip", requireAuth, requireDeploymentAdmin, handleExportAllZip);
app.get("/api/deployments/export-all-zip", requireAuth, requireDeploymentAdmin, handleExportAllZip);
app.get("/api/deployments/backup-fleet", requireAuth, requireDeploymentAdmin, handleExportAllZip);

// Explicit route registrations for single project archive
app.get("/api/deployments/export-zip/:id", requireAuth, requireProjectAccess, handleExportSingleZip);
app.get("/api/deployments/backup/:id", requireAuth, requireProjectAccess, handleExportSingleZip);
app.get("/api/deployments/backup-zip/:id", requireAuth, requireProjectAccess, handleExportSingleZip);

// Restore / Deploy from Backup (.zip or JSON)
app.post(["/api/deployments/restore", "/api/deployments/restore/:id"], requireAuth, uploadDeployMemory.single("file"), async (req, res) => {
  try {
    const targetProjectId = req.params.id || req.body.targetProjectId || null;
    const keepDomains = req.body.keepDomains !== "false" && req.body.keepDomains !== false;
    const autoDeploy = req.body.autoDeploy !== "false" && req.body.autoDeploy !== false;
    const overwrite = req.body.overwrite === "true" || req.body.overwrite === true;

    if (req.file && req.file.buffer) {
      const result = await deploymentEngine.restoreFromZipBuffer(req.file.buffer, {
        targetProjectId,
        keepDomains,
        autoDeploy,
        overwrite,
        name: req.body.name,
        subdomain: req.body.subdomain,
        baseDomain: req.body.baseDomain,
        domains: req.body.domains,
        framework: req.body.framework,
        env: req.body.env,
        rootDir: req.body.rootDir,
        installCmd: req.body.installCmd,
        buildCmd: req.body.buildCmd,
        startCmd: req.body.startCmd
      });
      return res.json({ success: true, message: `Successfully restored ${result.restoredCount} project(s)!`, ...result });
    } else if (req.body && (req.body.projects || req.body.project)) {
      const manifest = req.body.projects ? req.body : { projects: [req.body.project || req.body] };
      const result = deploymentEngine.importProjectsBackup(manifest, overwrite ? "overwrite" : "merge");
      return res.json({ success: true, message: `Successfully imported ${result.added + result.updated} project(s)!`, ...result });
    } else {
      return res.status(400).json({ error: "No backup .zip file or JSON manifest provided" });
    }
  } catch (err) {
    console.error("Deployments restore error:", err);
    res.status(500).json({ success: false, error: err.message || "Failed to restore backup" });
  }
});

// ── DIRECT ZIP DEPLOY (FIRST-CLASS FEATURE) ──────────────────────────────────
app.post("/api/deployments/deploy-zip", requireAuth, uploadDeployMemory.single("file"), async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ success: false, error: "No ZIP archive file uploaded" });
    }

    const options = {
      name: req.body.name,
      subdomain: req.body.subdomain,
      baseDomain: req.body.baseDomain,
      domains: req.body.domains,
      framework: req.body.framework || "auto",
      env: req.body.env,
      rootDir: req.body.rootDir || "",
      installCmd: req.body.installCmd,
      buildCmd: req.body.buildCmd,
      startCmd: req.body.startCmd,
      targetProjectId: req.body.targetProjectId || null,
      autoDeploy: req.body.autoDeploy !== "false" && req.body.autoDeploy !== false,
      overwrite: req.body.overwrite === "true" || req.body.overwrite === true
    };

    const result = await deploymentEngine.restoreFromZipBuffer(req.file.buffer, options);
    const deployedProject = result.projects?.[0] || null;

    res.json({
      success: true,
      message: `Project "${deployedProject?.name || 'ZIP App'}" successfully imported and queued for deployment!`,
      project: deployedProject,
      ...result
    });
  } catch (err) {
    console.error("Direct ZIP deploy error:", err);
    res.status(500).json({ success: false, error: err.message || "Failed to deploy ZIP archive" });
  }
});

// ── 1-CLICK STARTER TEMPLATES ───────────────────────────────────────────────
app.post("/api/deployments/deploy-template", requireAuth, async (req, res) => {
  try {
    const { template, name, subdomain, baseDomain, domains, env, autoDeploy } = req.body;
    if (!template) {
      return res.status(400).json({ success: false, error: "Template identifier is required (e.g. 'vite-react', 'nextjs', 'static', 'express', 'fastapi')" });
    }

    const result = await deploymentEngine.createProjectFromTemplate(template, {
      name,
      subdomain,
      baseDomain,
      domains,
      env,
      autoDeploy: autoDeploy !== false
    });

    res.json({
      success: true,
      message: `Starter project "${result.project?.name}" created and queued for deployment!`,
      project: result.project
    });
  } catch (err) {
    console.error("Deploy template error:", err);
    res.status(500).json({ success: false, error: err.message || "Failed to create starter template" });
  }
});

app.post("/api/deployments/import-backup", requireAuth, (req, res) => {
  try {
    const { backup, mode } = req.body;
    const result = deploymentEngine.importProjectsBackup(backup, mode || "merge");
    res.json({ success: true, ...result });
  } catch(e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// Logs endpoint via SSE
app.get("/api/deployments/logs/:id", requireAuth, requireProjectAccess, (req, res) => {
  const { id } = req.params;
  const token = req.query.token;
  // Allow token via query param since EventSource can't set headers
  if (!token) return res.status(401).end();
  const logFile = path.join(deploymentEngine.LOGS_DIR, `${id}.log`);
  
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  
  // Always send initial content (empty string if deploy hasn't started writing logs yet)
  const initialLogs = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
  res.write(`data: ${JSON.stringify({ logs: initialLogs })}\n\n`);

  const watcher = fs.watch(deploymentEngine.LOGS_DIR, (eventType, filename) => {
    if (filename === `${id}.log`) {
      try {
        const logs = fs.readFileSync(logFile, "utf8");
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ logs })}\n\n`);
        }
      } catch(e) {}
    }
  });

  req.on('close', () => {
    watcher.close();
  });
});
// AI Auto-Fix Endpoints
app.get("/api/settings/ai", requireAuth, (req, res) => {
  const db = readDb();
  if (!db.settings) db.settings = {};
  if (!db.settings.ai) db.settings.ai = { provider: "openrouter", model: "google/gemini-2.5-flash", apiKey: "" };
  res.json({ success: true, aiSettings: db.settings.ai });
});

app.get("/api/settings/ai/ollama-models", requireAuth, async (req, res) => {
  try {
    const axios = require('axios');
    const response = await axios.get('http://127.0.0.1:11434/api/tags');
    res.json({ success: true, models: response.data.models.map(m => m.name) });
  } catch (error) {
    res.status(500).json({ error: "Failed to connect to Ollama. Is it running on localhost:11434?" });
  }
});

app.post("/api/settings/ai", requireAuth, (req, res) => {
  const db = readDb();
  if (!db.settings) db.settings = {};
  db.settings.ai = req.body.settings;
  writeDb(db);
  res.json({ success: true, message: "AI settings saved successfully." });
});

app.post("/api/deployments/fix/:id", requireAuth, requireProjectAccess, async (req, res) => {
  const { id } = req.params;
  const { logs } = req.body;
  const project = deploymentEngine.getProject(id);
  const db = readDb();
  const aiSettings = db.settings?.ai || { provider: "openrouter", model: "google/gemini-2.5-flash", apiKey: "" };
  
  if (!project) return res.status(404).json({ error: "Project not found" });
  if (aiSettings.provider === 'openrouter' && !aiSettings.apiKey) {
    return res.status(400).json({ error: "OpenRouter API key is missing. Please configure it in AI Settings." });
  }

  try {
    const liveDir = path.join(deploymentEngine.APPS_DIR, id);
    const fixResult = await fixWithAI(id, logs || "", liveDir, aiSettings);
    
    // Automatically trigger a redeploy after applying the fix
    deploymentEngine.deployProject(id).catch(err => {
      console.error(`Redeploy after AI fix failed for ${id}:`, err.message);
    });

    res.json({ success: true, fix: fixResult });
  } catch (error) {
    console.error("Auto-Fix failed:", error);
    res.status(500).json({ error: error.message || "Failed to run AI auto-fix." });
  }
});

app.post("/api/deployments/fix-port/:id", requireAuth, requireProjectAccess, async (req, res) => {
  const { id } = req.params;
  const project = deploymentEngine.getProject(id);
  if (!project) return res.status(404).json({ error: "Project not found" });

  try {
    const liveDir = path.join(deploymentEngine.APPS_DIR, id);
    const targetPort = project.port || 3000;
    
    const fixedFiles = deploymentEngine.autoFixProjectPorts(liveDir, targetPort, id);
    
    // Automatically trigger a redeploy after applying port fix
    deploymentEngine.deployProject(id).catch(err => {
      console.error(`Redeploy after port fix failed for project ${id}:`, err.message);
    });

    res.json({
      success: true,
      fixedFiles,
      message: fixedFiles.length > 0
        ? `Successfully auto-fixed hardcoded ports in ${fixedFiles.length} file(s): ${fixedFiles.join(", ")}. Redeploying now!`
        : `Scanned all project files (server.js, index.js, app.js, app.py, package.json). Universal port hijacker configured and redeploying on port ${targetPort}!`
    });
  } catch (error) {
    console.error("Port Auto-Fix failed:", error);
    res.status(500).json({ error: error.message || "Failed to auto-fix port." });
  }
});

app.post("/api/deployments/webhook", (req, res) => {
  const { projectId } = req.query;
  const projects = deploymentEngine.readProjects();

  const recordHistory = (proj, trigger, commitHash, commitMessage) => {
    const history = proj.deploymentHistory || [];
    history.unshift({ 
      id: crypto.randomUUID(), 
      triggeredBy: trigger, 
      commitHash: commitHash || null, 
      commitMessage: commitMessage || null, 
      timestamp: new Date().toISOString(), 
      status: "building" 
    });
    deploymentEngine.updateProject(proj.id, { deploymentHistory: history.slice(0, 20) });
  };

  const updateHistoryStatus = (projId, status) => {
    const p = deploymentEngine.getProject(projId);
    if (!p) return;
    const history = p.deploymentHistory || [];
    if (history[0]) history[0].status = status;
    deploymentEngine.updateProject(projId, { deploymentHistory: history });
  };

  if (projectId) {
    const project = projects.find(p => p.id === projectId);
    if (project) {
      // Verify HMAC signature if a webhook secret is set
      const secret = project.webhookSecret;
      if (secret) {
        const signature = req.headers["x-hub-signature-256"];
        if (!signature) return res.status(401).json({ success: false, message: "Missing signature" });
        const rawBody = JSON.stringify(req.body);
        const expectedSig = "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
        if (signature !== expectedSig) return res.status(401).json({ success: false, message: "Invalid signature" });
      }

      // Respect autoDeploy toggle (default: enabled for backwards compat)
      if (project.autoDeploy === false) {
        return res.json({ success: false, message: "Auto-deploy is disabled for this project" });
      }

      const commitHash = req.body?.head_commit?.id || null;
      const commitMsg = req.body?.head_commit?.message || null;
      recordHistory(project, "deploy-hook", commitHash, commitMsg);
      deploymentEngine.deployProject(projectId).then(() => {
        updateHistoryStatus(projectId, "success");
        if (project.discordNotify !== false)
          sendSystemAlertEmail(`Deploy Succeeded: ${project.name}`, `Your project was deployed automatically via webhook.`, "✅");
      }).catch(e => {
        updateHistoryStatus(projectId, "failed");
        if (project.discordNotify !== false)
          sendSystemAlertEmail(`Deploy Failed: ${project.name}`, `Your webhook deployment failed with error:<br><br><code>${e.message}</code>`, "❌");
        console.error(e);
      });
      return res.json({ success: true, message: `Webhook triggered deployment for ${project.name}` });
    }
    return res.status(404).json({ success: false, message: "Project not found" });
  }

  // Fallback: generic GitHub App / push event matching by repo name + branch
  const payload = req.body;
  if (payload && payload.repository) {
    const branch = payload.ref ? payload.ref.replace("refs/heads/", "") : "main";
    
    // Check for branch deletion
    if (payload.deleted === true) {
      const db = readDb();
      const previewProject = Object.values(db.deployments).find(p => 
        p.repository.includes(payload.repository.name) && 
        p.branch === branch && 
        p.isPreview === true
      );
      if (previewProject) {
        deploymentEngine.stopProject(previewProject.id);
        delete db.deployments[previewProject.id];
        writeDb(db);
        return res.json({ success: true, message: `Preview deployment for deleted branch ${branch} has been removed` });
      }
      return res.json({ success: true, message: `Branch deleted, no preview found to remove.` });
    }

    const matchingMainProject = projects.find(p =>
      p.repository.includes(payload.repository.name) && !p.isPreview && p.autoDeploy !== false
    );

    if (matchingMainProject) {
      if (matchingMainProject.branch === branch) {
        // Normal Main Deploy
        const commitHash = payload.head_commit?.id || null;
        const commitMsg = payload.head_commit?.message || null;
        recordHistory(matchingMainProject, "github-push", commitHash, commitMsg);
        deploymentEngine.deployProject(matchingMainProject.id).then(() => {
          updateHistoryStatus(matchingMainProject.id, "success");
          if (matchingMainProject.discordNotify !== false)
            sendSystemAlertEmail(`Deploy Succeeded: ${matchingMainProject.name}`, `Your GitHub push automatically built and deployed your project.`, "✅");
        }).catch(e => {
          updateHistoryStatus(matchingMainProject.id, "failed");
          if (matchingMainProject.discordNotify !== false)
            sendSystemAlertEmail(`Deploy Failed: ${matchingMainProject.name}`, `Your GitHub push deployment failed with error:<br><br><code>${e.message}</code>`, "❌");
          console.error(e);
        });
        return res.json({ success: true, message: `Webhook triggered deployment for ${matchingMainProject.name}` });
      } else if (matchingMainProject.previewDeploymentsEnabled === true) {
        // Preview Deploy
        const db = readDb();
        let previewProject = Object.values(db.deployments).find(p => 
          p.parentProjectId === matchingMainProject.id && p.branch === branch
        );

        if (!previewProject) {
          const newId = crypto.randomUUID();
          previewProject = {
            ...matchingMainProject,
            id: newId,
            name: `${matchingMainProject.name} (Preview: ${branch})`,
            branch: branch,
            parentProjectId: matchingMainProject.id,
            isPreview: true,
            status: "idle",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            port: null
          };
          db.deployments[newId] = previewProject;
          writeDb(db);
        }

        const commit = payload.head_commit?.message || null;
        recordHistory(previewProject, "github-push-preview", commit);
        deploymentEngine.deployProject(previewProject.id).then(() => {
          updateHistoryStatus(previewProject.id, "success");
        }).catch(e => {
          updateHistoryStatus(previewProject.id, "failed");
          console.error(e);
        });
        return res.json({ success: true, message: `Webhook triggered Preview Deployment for branch ${branch}` });
      }
    }
  }
  res.json({ success: false, message: "No matching project found for webhook" });
});

// Get webhook status for a project (public for checking)
app.get("/api/deployments/webhook-status/:id", requireAuth, (req, res) => {
  const project = deploymentEngine.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found" });
  res.json({
    autoDeploy: project.autoDeploy !== false,
    discordNotify: project.discordNotify !== false,
    webhookSecret: project.webhookSecret ? true : false,
    deploymentHistory: project.deploymentHistory || []
  });
});

// =====================
// GITHUB INTEGRATIONS API
// =====================
app.get("/api/github/repos", requireAuth, async (req, res) => {
  try {
    const repos = await githubIntegrations.fetchGithubRepos();
    res.json({ success: true, repos });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/api/github/branches", requireAuth, async (req, res) => {
  try {
    const { repo } = req.query;
    if (!repo) return res.status(400).json({ error: "Repo is required" });
    const branches = await githubIntegrations.fetchGithubBranches(repo);
    res.json({ success: true, branches });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/api/github/scan", requireAuth, async (req, res) => {
  try {
    const { repo, branch, rootDir } = req.query;
    if (!repo) return res.status(400).json({ error: "Repo is required" });
    const scanResult = await githubIntegrations.scanGithubRepo(repo, branch, rootDir);
    res.json({ success: true, scanResult });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/integrations/github", requireAuth, async (req, res) => {
  const { token } = req.body;
  if (!token || !token.trim()) return res.status(400).json({ error: "Token required" });
  try {
    const axios = require('axios');
    const userRes = await axios.get("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${token.trim()}`,
        Accept: "application/vnd.github.v3+json",
        "User-Agent": "LootOps-Storage-Server/1.0"
      }
    });
    githubIntegrations.saveGithubToken(token.trim());
    res.json({ 
      success: true, 
      message: `Connected successfully as @${userRes.data.login}!`,
      username: userRes.data.login
    });
  } catch (err) {
    const msg = err.response?.data?.message || err.message;
    res.status(400).json({ success: false, error: `Invalid GitHub token: ${msg}` });
  }
});

app.delete("/api/integrations/github", requireAuth, (req, res) => {
  githubIntegrations.saveGithubToken("");
  res.json({ success: true, message: "Disconnected GitHub account" });
});

app.post("/api/github/webhook/setup", requireAuth, async (req, res) => {
  try {
    const { repoUrl, webhookUrl } = req.body;
    if (!repoUrl || !webhookUrl) return res.status(400).json({ error: "Missing required fields" });
    
    const parsed = new URL(repoUrl);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return res.status(400).json({ error: "Invalid GitHub URL" });
    
    let repoName = parts[1];
    if (repoName.endsWith(".git")) repoName = repoName.slice(0, -4);
    const repoFullName = `${parts[0]}/${repoName}`;

    const result = await githubIntegrations.createGithubWebhook(repoFullName, webhookUrl);
    res.json({ success: true, message: result.message || "Webhook successfully created" });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/github/create-repo-from-html", requireAuth, async (req, res) => {
  try {
    let { repoName, description, isPrivate, htmlContent, projectId } = req.body;
    let files = [];

    if (projectId) {
      const proj = deploymentEngine.getProject(projectId);
      if (!proj) return res.status(404).json({ error: "Project not found" });
      if (!repoName) repoName = proj.name;
      if (!htmlContent && proj.rawContent) htmlContent = proj.rawContent;

      const physicalDir = path.join(deploymentEngine.APPS_DIR, projectId);
      if (fs.existsSync(physicalDir) && fs.statSync(physicalDir).isDirectory()) {
        const collectFiles = (dir, prefix = "") => {
          const items = fs.readdirSync(dir);
          for (const item of items) {
            if (item === ".git" || item === "node_modules" || item === ".next" || item === "dist" || item === "build") continue;
            const fullPath = path.join(dir, item);
            const relPath = prefix ? `${prefix}/${item}` : item;
            if (fs.statSync(fullPath).isDirectory()) {
              collectFiles(fullPath, relPath);
            } else {
              try {
                const content = fs.readFileSync(fullPath);
                files.push({ path: relPath, content });
              } catch {}
            }
          }
        };
        collectFiles(physicalDir);
      }
    }

    const result = await githubIntegrations.createRepoWithFiles({
      repoName,
      description: description || `Repository for ${repoName} created via LootOps`,
      isPrivate: Boolean(isPrivate),
      files,
      htmlContent: htmlContent || "<!DOCTYPE html>\n<html>\n<head><title>Deployed with LootOps</title></head>\n<body>\n  <h1>Welcome</h1>\n</body>\n</html>"
    });

    let updatedProject = null;
    if (projectId) {
      updatedProject = deploymentEngine.updateProject(projectId, {
        repository: result.repoUrl,
        branch: result.branch,
        framework: "static"
      });
      try {
        const proto = req.headers['x-forwarded-proto'] || (req.headers.host && req.headers.host.includes('localhost') ? 'http' : 'https');
        const host = req.headers['x-forwarded-host'] || req.headers.host;
        const webhookUrl = `${proto}://${host}/api/deployments/webhook/${projectId}`;
        await githubIntegrations.createGithubWebhook(result.repoFullName, webhookUrl);
      } catch (hookErr) {
        console.warn("Auto-webhook setup warning:", hookErr.message);
      }
    }

    res.json({
      success: true,
      message: `Created GitHub repository ${result.repoFullName} and pushed HTML files!`,
      ...result,
      project: updatedProject
    });
  } catch (err) {
    console.error("Create repo from HTML error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/api/github/login", (req, res) => {
  const clientId = process.env.GITHUB_CLIENT_ID;
  if (!clientId) {
    return res.status(500).send("GITHUB_CLIENT_ID is not configured in .env.local");
  }
  
  const proto = req.headers['x-forwarded-proto'] || (req.headers.host && req.headers.host.includes('localhost') ? 'http' : 'https');
  let host = req.headers['x-forwarded-host'] || req.headers.host;
  if (host && host.includes(':5000')) host = host.replace(':5000', ':3000');
  
  const callbackUrl = process.env.FRONTEND_URL 
    ? `${process.env.FRONTEND_URL}/api/github/callback` 
    : `${proto}://${host}/api/github/callback`;

  const redirectUri = `https://github.com/login/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(callbackUrl)}&scope=repo,admin:repo_hook`;
  res.redirect(redirectUri);
});

app.get("/api/github/callback", async (req, res) => {
  const code = req.query.code;
  if (!code) {
    return res.status(400).send("No code provided");
  }

  try {
    await githubIntegrations.exchangeCodeForToken(code);
    
    const proto = req.headers['x-forwarded-proto'] || (req.headers.host && req.headers.host.includes('localhost') ? 'http' : 'https');
    let host = req.headers['x-forwarded-host'] || req.headers.host;
    if (host && host.includes(':5000')) host = host.replace(':5000', ':3000');
    
    const frontendUrl = process.env.FRONTEND_URL || `${proto}://${host}`;
    res.redirect(`${frontendUrl}/deployments?github_connected=true`);
  } catch (err) {
    console.error("OAuth error:", err.message);
    res.status(500).send("Failed to authenticate with GitHub: " + err.message);
  }
});

app.get("/api/integrations/github", requireAuth, (req, res) => {
  const token = githubIntegrations.getGithubToken();
  res.json({ success: true, connected: !!token });
});

// =====================
// CLOUDFLARE TUNNEL API
// =====================
app.get("/api/cloudflare/routes", requireAuth, (req, res) => {
  try {
    const routes = cloudflareManager.getRoutes();
    res.json({ success: true, routes });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get(["/api/cloudflare/cname", "/api/cloudflare/tunnel-cname"], requireAuth, (req, res) => {
  try {
    res.json({ success: true, cname: cloudflareManager.getTunnelCname() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/cloudflare/routes", requireAuth, async (req, res) => {
  const { hostname, port } = req.body;
  try {
    await cloudflareManager.addRoute(hostname, port);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete("/api/cloudflare/routes", requireAuth, async (req, res) => {
  const { hostname } = req.body;
  try {
    await cloudflareManager.deleteRoute(hostname);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/cloudflare/restart", requireAuth, async (req, res) => {
  try {
    await cloudflareManager.restartTunnel();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =====================
// SYSTEM SETUP & ONBOARDING API
// =====================
app.get("/api/system/setup-status", (req, res) => {
  try {
    const config = systemConfig.getSystemConfig();
    const cname = cloudflareManager.getTunnelCname();
    const routes = cloudflareManager.getRoutes();
    const dbData = readDb();
    
    res.json({
      success: true,
      setupCompleted: config.setupCompleted,
      backendHostname: config.backendHostname,
      backendPort: config.backendPort || PORT,
      baseDomain: config.baseDomain,
      frontendUrl: config.frontendUrl,
      tunnel: {
        ...config.tunnel,
        cname,
        routesCount: routes.length
      },
      allowedOrigins: dbData.settings?.allowedOrigins || config.allowedOrigins || [],
      allowedEmails: dbData.settings?.allowedEmails || config.adminEmails || [],
      systemInfo: {
        platform: os.platform(),
        uptime: process.uptime(),
        nodeVersion: process.version
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/api/system/config", requireAuth, (req, res) => {
  try {
    const config = systemConfig.getSystemConfig();
    res.json({ success: true, config });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/system/setup", async (req, res) => {
  try {
    // Check if auth token or valid API key is present
    let isAuthorized = false;
    let apiKeyHeader = req.headers["x-api-key"];
    if (apiKeyHeader && apiKeyHeader === API_KEY) isAuthorized = true;

    if (!isAuthorized) {
      let token = req.headers["authorization"];
      if (token && token.startsWith("Bearer ")) token = token.split(" ")[1];
      if (token) {
        try {
          const decoded = jwt.verify(token, process.env.JWT_SECRET || "default_secret");
          if (decoded) isAuthorized = true;
        } catch (e) {}
      }
    }

    const currentConfig = systemConfig.getSystemConfig();
    if (!currentConfig.setupCompleted) {
      // First time setup is accessible to bootstrap the server
      isAuthorized = true;
    }

    if (!isAuthorized) {
      return res.status(401).json({ success: false, error: "Unauthorized. Admin credentials or API key required." });
    }

    const {
      backendHostname,
      baseDomain,
      frontendUrl,
      adminEmail,
      allowedOrigins,
      tunnelName,
      tunnelToken,
      credentialsFile,
      autoConfigureTunnel
    } = req.body;

    const updates = {
      setupCompleted: true
    };

    if (backendHostname) updates.backendHostname = backendHostname.trim().toLowerCase();
    if (baseDomain) updates.baseDomain = baseDomain.trim().toLowerCase();
    if (frontendUrl) updates.frontendUrl = frontendUrl.trim();

    if (Array.isArray(allowedOrigins)) {
      updates.allowedOrigins = allowedOrigins;
      const db = readDb();
      if (!db.settings) db.settings = {};
      db.settings.allowedOrigins = Array.from(new Set([...(db.settings.allowedOrigins || []), ...allowedOrigins]));
      writeDb(db);
    }

    if (adminEmail && typeof adminEmail === "string") {
      const email = adminEmail.trim().toLowerCase();
      updates.adminEmails = [email];
      const db = readDb();
      if (!db.settings) db.settings = {};
      if (!db.settings.allowedEmails) db.settings.allowedEmails = [];
      if (!db.settings.allowedEmails.includes(email)) {
        db.settings.allowedEmails.push(email);
      }
      if (!db.users) db.users = {};
      if (!db.users[email]) {
        db.users[email] = { email, role: "super_admin", createdAt: new Date().toISOString() };
      }
      writeDb(db);
    }

    // Auto-configure tunnel if requested
    let tunnelResult = null;
    if (autoConfigureTunnel || tunnelToken || tunnelName) {
      try {
        tunnelResult = await cloudflareManager.setupTunnelConfig({
          tunnelName: tunnelName || 'deploye',
          token: tunnelToken,
          credentialsFile,
          backendHostname: updates.backendHostname || currentConfig.backendHostname,
          backendPort: currentConfig.backendPort || PORT,
          baseDomain: updates.baseDomain || currentConfig.baseDomain
        });
      } catch (tErr) {
        console.warn("Tunnel setup warning:", tErr.message);
        tunnelResult = { warning: tErr.message };
      }
    }

    const saved = systemConfig.updateSystemConfig(updates);
    res.json({
      success: true,
      message: "System setup successfully configured!",
      config: saved,
      tunnel: tunnelResult
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/system/tunnel/auto-setup", requireAuth, async (req, res) => {
  try {
    const { tunnelName, token, credentialsFile, backendHostname, baseDomain } = req.body;
    const result = await cloudflareManager.setupTunnelConfig({
      tunnelName,
      token,
      credentialsFile,
      backendHostname,
      baseDomain
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/api/system/tunnel/test", requireAuth, async (req, res) => {
  try {
    const result = await cloudflareManager.testTunnelConnection();
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Admin Origins endpoints for /setup HTML interface
app.get("/admin/settings", (req, res) => {
  const apiKey = req.headers["x-api-key"];
  if (apiKey !== API_KEY) {
    return res.status(401).json({ error: "Invalid API key" });
  }
  const db = readDb();
  const sysConfig = systemConfig.getSystemConfig();
  res.json({
    allowedOrigins: db.settings?.allowedOrigins || [],
    systemConfig: sysConfig
  });
});

app.post("/admin/settings/origins", (req, res) => {
  const apiKey = req.headers["x-api-key"];
  if (apiKey !== API_KEY) {
    return res.status(401).json({ error: "Invalid API key" });
  }
  const { origin } = req.body;
  if (!origin) return res.status(400).json({ error: "Origin is required" });

  const db = readDb();
  if (!db.settings) db.settings = {};
  if (!db.settings.allowedOrigins) db.settings.allowedOrigins = [];
  if (!db.settings.allowedOrigins.includes(origin)) {
    db.settings.allowedOrigins.push(origin);
    writeDb(db);
  }
  res.json({ success: true, allowedOrigins: db.settings.allowedOrigins });
});

app.delete("/admin/settings/origins", (req, res) => {
  const apiKey = req.headers["x-api-key"];
  if (apiKey !== API_KEY) {
    return res.status(401).json({ error: "Invalid API key" });
  }
  const { origin } = req.body;
  if (!origin) return res.status(400).json({ error: "Origin is required" });

  const db = readDb();
  if (db.settings && db.settings.allowedOrigins) {
    db.settings.allowedOrigins = db.settings.allowedOrigins.filter(o => o !== origin);
    writeDb(db);
  }
  res.json({ success: true, allowedOrigins: db.settings?.allowedOrigins || [] });
});


// =====================
// HEALTH & GENERAL
// =====================
app.get("/api/health", (req, res) => {
  res.json({ ok: true, uptime: process.uptime(), timestamp: new Date().toISOString() });
});

app.get("/", (req, res) => {
  if (req.query.code) {
    return res.redirect(`/api/github/callback?code=${req.query.code}`);
  }
  res.send("Storage Server Admin API Running 🔒");
});

// =====================
// WATCHDOG API
// =====================
app.get("/api/watchdog/status", requireAuth, (req, res) => {
  res.json(watchdog.getWatchdogState());
});

app.get("/api/watchdog/logs", requireAuth, (req, res) => {
  res.json(watchdog.getWatchdogLogs(150));
});

app.post("/api/watchdog/run-cycle", requireAuth, async (req, res) => {
  try {
    await watchdog.runWatchdogCycle(true);
    res.json({ success: true, message: "Watchdog check cycle completed", state: watchdog.getWatchdogState() });
  } catch (err) {
    res.status(500).json({ error: "Failed to run watchdog cycle: " + err.message });
  }
});

app.post("/api/watchdog/clear-logs", requireAuth, (req, res) => {
  watchdog.clearWatchdogLogs();
  res.json({ success: true, message: "Logs cleared" });
});

app.post("/api/watchdog/reset-counters", requireAuth, (req, res) => {
  watchdog.resetRecoveryCounters();
  res.json({ success: true, message: "Recovery counters reset", state: watchdog.getWatchdogState() });
});

app.post("/api/watchdog/test-webhook", requireAuth, (req, res) => {
  const { url } = req.body;
  const targetUrl = url || watchdog.getWatchdogState().config?.notificationWebhooks?.discord;
  if (!targetUrl) {
    return res.status(400).json({ error: "No webhook URL configured" });
  }
  watchdog.sendWebhookAlert(targetUrl, "🧪 Test notification from LootOps Server Watchdog! Alert delivery is working perfectly.", "info");
  res.json({ success: true, message: "Test alert dispatched" });
});

app.post("/api/watchdog/settings", requireAuth, (req, res) => {
  const { config } = req.body;
  const state = watchdog.getWatchdogState();
  state.config = { ...state.config, ...config };
  watchdog.writeWatchdogState(state);
  watchdog.appendLog("info", "system", "config_update", "Watchdog settings updated via API.");
  // Restart watchdog to apply new interval if changed
  watchdog.stopWatchdog();
  if (state.config.enabled) {
    watchdog.startWatchdog();
  }
  res.json({ success: true, message: "Settings saved" });
});

app.post("/api/watchdog/action", requireAuth, (req, res) => {
  const { action, service } = req.body;
  watchdog.appendLog("warning", "manual", "manual_action", `Manual action triggered: ${action} on ${service || 'system'}`);
  if (action === "reboot") {
    exec("sudo reboot");
    return res.json({ success: true, message: "Reboot initiated" });
  } else if (action === "restart_service" && service) {
    if (service === "cloud-backend") {
      exec("pm2 restart cloud-backend");
    } else {
      exec(`sudo systemctl restart ${service}`);
    }
    return res.json({ success: true, message: `Service ${service} restart initiated` });
  } else if (action === "update_backend") {
    const backendDir = __dirname;
    res.json({ success: true, message: "Backend update started. Server will restart in a few seconds." });
    setTimeout(() => {
      exec(`cd "${backendDir}" && git pull origin main`, (err, stdout, stderr) => {
        if (err) { console.error("[self-update] git pull failed:", stderr || err.message); return; }
        console.log("[self-update] git pull:", stdout);
        exec("pm2 restart cloud-backend", (err2) => {
          if (err2) console.error("[self-update] pm2 restart failed:", err2.message);
          else console.log("[self-update] cloud-backend restarted.");
        });
      });
    }, 300);
    return;
  }
  res.status(400).json({ error: "Invalid action" });
});

// =====================
// SERVER SELF-UPDATE
// =====================
app.post("/api/server/update", requireAuth, (req, res) => {
  const backendDir = __dirname;
  res.json({ success: true, message: "Update started. Server will restart shortly." });
  setTimeout(() => {
    exec(`cd "${backendDir}" && git pull origin main`, (err, stdout, stderr) => {
      if (err) {
        console.error("[self-update] git pull failed:", stderr || err.message);
        return;
      }
      console.log("[self-update] git pull success:", stdout);
      exec("pm2 restart cloud-backend", (err2) => {
        if (err2) console.error("[self-update] pm2 restart failed:", err2.message);
        else console.log("[self-update] cloud-backend restarted successfully.");
      });
    });
  }, 500);
});

// =====================
// SECURE VAULT
// =====================
const vaultTokens = {};

app.get("/api/vault/status", requireAuth, (req, res) => {
  const db = readDb();
  const email = req.user.email || req.user.uid;
  const isSetup = !!(db.vaults && db.vaults[email] && db.vaults[email].pinHash);
  res.json({ enabled: isSetup });
});

app.post("/api/vault/setup", requireAuth, (req, res) => {
  const { pin } = req.body;
  if (!pin) return res.status(400).json({ error: "PIN is required" });
  const db = readDb();
  const email = req.user.email || req.user.uid;
  const pinHash = crypto.createHash("sha256").update(pin).digest("hex");
  if (!db.vaults) db.vaults = {};
  db.vaults[email] = { pinHash, createdAt: new Date().toISOString() };
  writeDb(db);
  res.json({ success: true });
});

app.post("/api/vault/change-pin", requireAuth, (req, res) => {
  const { currentPin, newPin } = req.body;
  if (!currentPin || !newPin) return res.status(400).json({ error: "Current PIN and New PIN are required" });
  const db = readDb();
  const email = req.user.email || req.user.uid;
  
  if (!db.vaults || !db.vaults[email] || !db.vaults[email].pinHash) {
    return res.status(400).json({ error: "Vault not configured" });
  }

  const currentPinHash = crypto.createHash("sha256").update(currentPin).digest("hex");
  if (db.vaults[email].pinHash !== currentPinHash) {
    return res.status(403).json({ error: "Incorrect current PIN" });
  }

  const newPinHash = crypto.createHash("sha256").update(newPin).digest("hex");
  db.vaults[email].pinHash = newPinHash;
  writeDb(db);
  res.json({ success: true });
});

app.post("/api/vault/forgot-pin", requireAuth, async (req, res) => {
  try {
    const db = readDb();
    const email = req.user.email || req.user.uid;
    
    // Generate a 6-digit OTP
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes
    
    if (!db.mfaCodes) db.mfaCodes = {};
    db.mfaCodes[email] = { code, expiresAt };
    writeDb(db);

    const mailOptions = {
      from: process.env.EMAIL_USER,
      to: email,
      subject: "Secure Vault PIN Reset Code",
      text: `Your Secure Vault PIN reset code is: ${code}\nThis code will expire in 10 minutes.`,
      html: `<h2>Secure Vault PIN Reset</h2><p>Your PIN reset code is: <strong>${code}</strong></p><p>This code will expire in 10 minutes.</p>`,
    };

    await transporter.sendMail(mailOptions);
    res.json({ success: true, message: "Verification email sent" });
  } catch (error) {
    console.error("Failed to send reset code:", error);
    res.status(500).json({ error: "Failed to send reset code" });
  }
});

app.post("/api/vault/reset-pin", requireAuth, (req, res) => {
  const { code, newPin } = req.body;
  if (!code || !newPin) return res.status(400).json({ error: "Code and New PIN are required" });
  const db = readDb();
  const email = req.user.email || req.user.uid;
  
  if (!db.mfaCodes || !db.mfaCodes[email]) {
    return res.status(400).json({ error: "Invalid or expired reset code" });
  }
  
  if (db.mfaCodes[email].code !== code) {
    return res.status(400).json({ error: "Incorrect reset code" });
  }
  
  if (Date.now() > db.mfaCodes[email].expiresAt) {
    delete db.mfaCodes[email];
    writeDb(db);
    return res.status(400).json({ error: "Reset code has expired" });
  }
  
  const newPinHash = crypto.createHash("sha256").update(newPin).digest("hex");
  if (!db.vaults) db.vaults = {};
  if (!db.vaults[email]) db.vaults[email] = { createdAt: new Date().toISOString() };
  
  db.vaults[email].pinHash = newPinHash;
  delete db.mfaCodes[email];
  writeDb(db);
  
  res.json({ success: true });
});

app.post("/api/vault/verify", requireAuth, (req, res) => {
  const { pin } = req.body;
  const db = readDb();
  const email = req.user.email || req.user.uid;
  const vault = db.vaults?.[email];
  if (!vault) return res.status(400).json({ error: "Vault not set up" });
  
  const pinHash = crypto.createHash("sha256").update(pin).digest("hex");
  if (vault.pinHash !== pinHash) return res.status(401).json({ error: "Incorrect PIN" });
  
  const token = crypto.randomBytes(32).toString("hex");
  vaultTokens[token] = { email, expires: Date.now() + 30 * 60 * 1000 };
  res.json({ token });
});

app.post("/api/vault/email/send", requireAuth, async (req, res) => {
  try {
    const db = readDb();
    const email = req.user.email || req.user.uid;
    const vault = db.vaults?.[email];
    if (!vault) return res.status(400).json({ error: "Vault not set up" });

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000;
    
    if (!db.mfaCodes) db.mfaCodes = {};
    db.mfaCodes[email] = { code, expiresAt };
    writeDb(db);

    const mailOptions = {
      from: process.env.EMAIL_USER,
      to: email,
      subject: "Vault Unlock Code",
      text: `Your Vault unlock code is: ${code}\nThis code will expire in 10 minutes.`,
      html: `<h2>Vault Unlock Code</h2><p>Your unlock code is: <strong>${code}</strong></p><p>This code will expire in 10 minutes.</p>`,
    };

    await transporter.sendMail(mailOptions);
    res.json({ success: true, message: "Verification email sent" });
  } catch (error) {
    console.error("Failed to send unlock code:", error);
    res.status(500).json({ error: "Failed to send unlock code" });
  }
});

app.post("/api/vault/email/verify", requireAuth, (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: "Code is required" });
  const db = readDb();
  const email = req.user.email || req.user.uid;
  
  const vault = db.vaults?.[email];
  if (!vault) return res.status(400).json({ error: "Vault not set up" });

  if (!db.mfaCodes || !db.mfaCodes[email]) {
    return res.status(400).json({ error: "Invalid or expired code" });
  }
  
  if (db.mfaCodes[email].code !== code) {
    return res.status(400).json({ error: "Incorrect code" });
  }
  
  if (Date.now() > db.mfaCodes[email].expiresAt) {
    delete db.mfaCodes[email];
    writeDb(db);
    return res.status(400).json({ error: "Code has expired" });
  }
  
  delete db.mfaCodes[email];
  writeDb(db);
  
  const token = crypto.randomBytes(32).toString("hex");
  vaultTokens[token] = { email, expires: Date.now() + 30 * 60 * 1000 };
  res.json({ token, success: true });
});

app.get("/api/vault/skip-token", requireAuth, (req, res) => {
  return res.status(403).json({ error: "Skip token not allowed" });
});


app.post("/api/vault/change-pin", requireAuth, (req, res) => {
  const { currentPin, newPin } = req.body;
  const db = readDb();
  const email = req.user.email || req.user.uid;
  const vault = db.vaults?.[email];
  if (!vault) return res.status(400).json({ error: "Vault not set up" });
  
  const currentHash = crypto.createHash("sha256").update(currentPin).digest("hex");
  if (vault.pinHash !== currentHash) return res.status(401).json({ error: "Incorrect Current PIN" });
  
  const newHash = crypto.createHash("sha256").update(newPin).digest("hex");
  vault.pinHash = newHash;
  writeDb(db);
  res.json({ success: true });
});

app.post("/api/vault/disable", requireAuth, (req, res) => {
  const { pin } = req.body;
  const db = readDb();
  const email = req.user.email || req.user.uid;
  const vault = db.vaults?.[email];
  if (!vault) return res.status(400).json({ error: "Vault not set up" });
  
  const pinHash = crypto.createHash("sha256").update(pin).digest("hex");
  if (vault.pinHash !== pinHash) return res.status(401).json({ error: "Incorrect PIN" });
  
  delete db.vaults[email];
  writeDb(db);
  res.json({ success: true });
});

app.post("/api/vault/move-in", requireAuth, (req, res) => {
  const { folder, name } = req.body;
  const targetFolder = (folder === "" || !folder) ? "root" : folder;
  const safeFolder = targetFolder === "root" ? "" : targetFolder;
  const email = req.user.email || req.user.uid;
  const sourcePath = path.join(UPLOAD_PATH, safeFolder, name);
  const destDir = path.join(UPLOAD_PATH, "_vault", email);
  const destPath = path.join(destDir, name);
  
  if (!fs.existsSync(sourcePath)) return res.status(404).json({ error: "File not found" });
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  
  fs.renameSync(sourcePath, destPath);
  
  // Remove from fileCache
  fileCache = fileCache.filter(f => !( (f.folder === targetFolder || f.folder === safeFolder || (targetFolder === "root" && (f.folder === "root" || f.folder === ""))) && f.name === name ));
  
  try {
    const db = readDb();
    delete db.files[`${targetFolder}/${name}`];
    delete db.files[`${safeFolder}/${name}`];
    writeDb(db);
  } catch (e) {}
  
  res.json({ success: true });
});

app.post("/api/vault/bulk-move-in", requireAuth, (req, res) => {
  const { files } = req.body;
  if (!Array.isArray(files) || files.length === 0)
    return res.status(400).json({ error: "Files array required" });

  const email = req.user.email || req.user.uid;
  const destDir = path.join(UPLOAD_PATH, "_vault", email);
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });

  const db = readDb();
  let moved = 0;
  files.forEach(({ folder, name }) => {
    const targetFolder = (folder === "" || !folder) ? "root" : folder;
    const safeFolder = targetFolder === "root" ? "" : targetFolder;
    const sourcePath = path.join(UPLOAD_PATH, safeFolder, name);
    const destPath = path.join(destDir, name);
    
    if (fs.existsSync(sourcePath)) {
      fs.renameSync(sourcePath, destPath);
      
      fileCache = fileCache.filter(f => !( (f.folder === targetFolder || f.folder === safeFolder || (targetFolder === "root" && (f.folder === "root" || f.folder === ""))) && f.name === name ));
      delete db.files[`${targetFolder}/${name}`];
      delete db.files[`${safeFolder}/${name}`];
      moved++;
    }
  });

  try {
    writeDb(db);
  } catch (e) {}

  res.json({ success: true, moved });
});

app.post("/api/vault/move-out", requireAuth, (req, res) => {
  const { folder, name } = req.body;
  const targetFolder = (folder === "" || !folder) ? "root" : folder;
  const safeFolder = targetFolder === "root" ? "" : targetFolder;
  const email = req.user.email || req.user.uid;
  const sourcePath = path.join(UPLOAD_PATH, "_vault", email, name);
  const destDir = path.join(UPLOAD_PATH, safeFolder);
  const destPath = path.join(destDir, name);
  
  if (!fs.existsSync(sourcePath)) return res.status(404).json({ error: "Vault file not found" });
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  
  fs.renameSync(sourcePath, destPath);
  
  const stats = fs.statSync(destPath);
  let type = "unknown";
  const ext = path.extname(name).toLowerCase();
  if ([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tiff", ".svg"].includes(ext)) type = "image";
  else if ([".mp4", ".mov", ".avi", ".mkv", ".webm"].includes(ext)) type = "video";
  else if ([".pdf"].includes(ext)) type = "pdf";
  else if ([".html", ".htm"].includes(ext)) type = "html";
  else if ([".zip", ".rar", ".7z", ".tar", ".gz"].includes(ext)) type = "archive";
  else if ([".apk", ".aab", ".exe", ".msi", ".dmg", ".pkg", ".deb", ".rpm", ".ipa", ".appx", ".appxbundle", ".msix", ".msixbundle", ".wgt", ".tpk", ".ipk", ".appimage"].includes(ext)) type = "installer";
  else if ([".txt", ".md", ".json", ".csv", ".xml"].includes(ext)) type = "code";

  const db = readDb();
  const customBaseUrl = db.settings?.customBaseUrl || "";
  const thumbFilename = `${name}-thumb.webp`;
  const hasThumb = fs.existsSync(path.join(THUMBNAIL_PATH, thumbFilename));

  const newEntry = {
    name: name,
    folder: targetFolder,
    size: stats.size,
    type,
    createdAt: stats.birthtime.toISOString(),
    url: customBaseUrl ? `${customBaseUrl}/file-serve/${targetFolder}/${name}` : `/file-serve/${targetFolder}/${name}`,
    thumbnailUrl: hasThumb ? (customBaseUrl ? `${customBaseUrl}/thumbnails/${thumbFilename}` : `/thumbnails/${thumbFilename}`) : null,
    isPublic: false,
    pinned: false,
    downloads: 0,
    owner: req.user.email
  };

  fileCache = [newEntry, ...fileCache.filter(f => !( (f.folder === targetFolder || f.folder === safeFolder) && f.name === name ))];

  db.files[`${targetFolder}/${name}`] = {
    isPublic: false,
    owner: req.user.email,
    downloads: 0,
    pinned: false,
    tags: [],
    note: ""
  };
  writeDb(db);

  res.json({ success: true });
});

app.post("/api/vault/delete", requireAuth, (req, res) => {
  const { name } = req.body;
  const email = req.user.email || req.user.uid;
  const filePath = path.join(UPLOAD_PATH, "_vault", email, name);
  
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Vault file not found" });
  
  fs.unlinkSync(filePath);
  
  // also delete thumbnail if exists
  const thumbPath = path.join(THUMBNAIL_PATH, `${name}-thumb.webp`);
  if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath);
  
  res.json({ success: true });
});

app.post("/api/vault/bulk-move-out", requireAuth, (req, res) => {
  const { files, folder } = req.body;
  if (!Array.isArray(files) || files.length === 0) {
    return res.status(400).json({ error: "Files array is required" });
  }

  const targetFolder = (folder === "" || !folder) ? "root" : folder;
  const safeFolder = targetFolder === "root" ? "" : targetFolder;
  const email = req.user.email || req.user.uid;
  const vaultDir = path.join(UPLOAD_PATH, "_vault", email);
  const destDir = path.join(UPLOAD_PATH, safeFolder);
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });

  const db = readDb();
  const customBaseUrl = db.settings?.customBaseUrl || "";
  let movedCount = 0;

  files.forEach(item => {
    const name = typeof item === "string" ? item : item.name;
    const sourcePath = path.join(vaultDir, name);
    const destPath = path.join(destDir, name);
    if (fs.existsSync(sourcePath)) {
      try {
        fs.renameSync(sourcePath, destPath);
        movedCount++;
        const stats = fs.statSync(destPath);
        let type = "unknown";
        const ext = path.extname(name).toLowerCase();
        if ([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tiff", ".svg"].includes(ext)) type = "image";
        else if ([".mp4", ".mov", ".avi", ".mkv", ".webm"].includes(ext)) type = "video";
        else if ([".pdf"].includes(ext)) type = "pdf";
        else if ([".html", ".htm"].includes(ext)) type = "html";
        else if ([".zip", ".rar", ".7z", ".tar", ".gz"].includes(ext)) type = "archive";
        else if ([".apk", ".aab", ".exe", ".msi", ".dmg", ".pkg", ".deb", ".rpm", ".ipa", ".appx", ".appxbundle", ".msix", ".msixbundle", ".wgt", ".tpk", ".ipk", ".appimage"].includes(ext)) type = "installer";
        else if ([".txt", ".md", ".json", ".csv", ".xml"].includes(ext)) type = "code";

        const thumbFilename = `${name}-thumb.webp`;
        const hasThumb = fs.existsSync(path.join(THUMBNAIL_PATH, thumbFilename));

        const newEntry = {
          name: name,
          folder: targetFolder,
          size: stats.size,
          type,
          createdAt: stats.birthtime.toISOString(),
          url: customBaseUrl ? `${customBaseUrl}/file-serve/${targetFolder}/${name}` : `/file-serve/${targetFolder}/${name}`,
          thumbnailUrl: hasThumb ? (customBaseUrl ? `${customBaseUrl}/thumbnails/${thumbFilename}` : `/thumbnails/${thumbFilename}`) : null,
          isPublic: false,
          pinned: false,
          downloads: 0,
          owner: req.user.email
        };

        fileCache = [newEntry, ...fileCache.filter(f => !( (f.folder === targetFolder || f.folder === safeFolder) && f.name === name ))];

        db.files[`${targetFolder}/${name}`] = {
          isPublic: false,
          owner: req.user.email,
          downloads: 0,
          pinned: false,
          tags: [],
          note: ""
        };
      } catch (e) {
        console.error("Error moving vault file:", name, e);
      }
    }
  });

  try { writeDb(db); } catch (e) {}

  res.json({ success: true, moved: movedCount });
});

app.post("/api/vault/bulk-delete", requireAuth, (req, res) => {
  const { files } = req.body;
  if (!Array.isArray(files) || files.length === 0) {
    return res.status(400).json({ error: "Files array is required" });
  }

  const email = req.user.email || req.user.uid;
  const vaultDir = path.join(UPLOAD_PATH, "_vault", email);

  let deletedCount = 0;
  files.forEach(item => {
    const name = typeof item === "string" ? item : item.name;
    const filePath = path.join(vaultDir, name);
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
        deletedCount++;
        const thumbPath = path.join(THUMBNAIL_PATH, `${name}-thumb.webp`);
        if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath);
      } catch (e) {
        console.error("Error deleting vault file:", name, e);
      }
    }
  });

  res.json({ success: true, deleted: deletedCount });
});

// ZIP BULK VAULT FILES
app.post("/api/vault/zip", requireAuth, (req, res) => {
  const token = req.headers["x-vault-token"] || req.query.vault_token || req.body.vault_token;
  const email = req.user.email || req.user.uid;
  if (!token || !vaultTokens[token] || vaultTokens[token].email !== email || vaultTokens[token].expires < Date.now()) {
    return res.status(401).json({ error: "Unauthorized vault access" });
  }

  const { files, zipName } = req.body;
  const vaultDir = path.join(UPLOAD_PATH, "_vault", email);
  if (!fs.existsSync(vaultDir)) {
    return res.status(404).json({ error: "Vault directory not found" });
  }

  let fileNames = [];
  if (Array.isArray(files) && files.length > 0) {
    fileNames = files.map(f => typeof f === "string" ? f : f.name);
  } else {
    fileNames = fs.readdirSync(vaultDir).filter(f => !f.endsWith(".tmp"));
  }

  const validFiles = fileNames.map(name => {
    const filePath = path.join(vaultDir, name);
    return { name, filePath, exists: fs.existsSync(filePath) && fs.statSync(filePath).isFile() };
  }).filter(f => f.exists);

  if (validFiles.length === 0) {
    return res.status(404).json({ error: "No accessible files found in vault to zip" });
  }

  const outputName = zipName ? `${zipName.replace(/[^a-zA-Z0-9.\-_]/g, "_")}.zip` : `vault-${Date.now()}.zip`;

  const archive = new archiver.ZipArchive({ zlib: { level: 9 } });
  archive.on("error", (err) => {
    console.error("Vault zip error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to create vault archive: " + err.message });
    }
  });

  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${outputName}"`);
  archive.pipe(res);

  validFiles.forEach(({ name, filePath }) => {
    archive.file(filePath, { name });
  });

  archive.finalize();
});

app.get("/api/vault/files", requireAuth, (req, res) => {
  const token = req.headers["x-vault-token"] || req.query.vault_token;
  const email = req.user.email || req.user.uid;
  if (!token || !vaultTokens[token] || vaultTokens[token].email !== email || vaultTokens[token].expires < Date.now()) {
    return res.status(401).json({ error: "Unauthorized vault access" });
  }
  
  const vaultDir = path.join(UPLOAD_PATH, "_vault", email);
  if (!fs.existsSync(vaultDir)) return res.json([]);
  
  const files = fs.readdirSync(vaultDir).filter(f => !f.endsWith(".tmp"));
  const fileData = files.map(file => {
    const fullPath = path.join(vaultDir, file);
    const stats = fs.statSync(fullPath);
    let type = "unknown";
    const ext = path.extname(file).toLowerCase();
    if ([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tiff", ".svg"].includes(ext)) type = "image";
    else if ([".mp4", ".mov", ".avi", ".mkv", ".webm"].includes(ext)) type = "video";
    else if ([".pdf"].includes(ext)) type = "pdf";
    else if ([".html", ".htm"].includes(ext)) type = "html";
    else if ([".zip", ".rar", ".7z", ".tar", ".gz"].includes(ext)) type = "archive";
    else if ([".apk", ".aab", ".exe", ".msi", ".dmg", ".pkg", ".deb", ".rpm", ".ipa", ".appx", ".appxbundle", ".msix", ".msixbundle", ".wgt", ".tpk", ".ipk", ".appimage"].includes(ext)) type = "installer";
    else if ([".txt", ".md", ".json", ".csv", ".xml"].includes(ext)) type = "code";
    
    const thumbFilename = `${file}-thumb.webp`;
    const hasThumb = fs.existsSync(path.join(THUMBNAIL_PATH, thumbFilename));

    return {
      name: file,
      folder: "_vault",
      size: stats.size,
      type,
      createdAt: stats.birthtime.toISOString(),
      url: `/api/vault/file-serve/${encodeURIComponent(file)}?vault_token=${token}`,
      thumbnailUrl: hasThumb ? `/thumbnails/${encodeURIComponent(thumbFilename)}` : null,
      isPublic: false,
      pinned: false,
      downloads: 0
    };
  });
  
  res.json(fileData);
});

app.get("/api/vault/file-serve/:name", (req, res) => {
  const token = req.query.vault_token;
  if (!token || !vaultTokens[token] || vaultTokens[token].expires < Date.now()) {
    return res.status(401).send("Unauthorized");
  }
  const email = vaultTokens[token].email;
  const name = req.params.name;
  const fullPath = path.join(UPLOAD_PATH, "_vault", email, name);
  if (!fs.existsSync(fullPath)) return res.status(404).send("File not found");
  res.sendFile(fullPath);
});

// =====================
// LFS API MOUNT
// =====================
const lfsRouter = createLfsRouter(UPLOAD_PATH, API_KEY, BASE_URL);
app.use('/lfs', lfsRouter);

// =====================
// BACKEND SETUP UI
// =====================
app.get("/setup", (req, res) => {
  res.sendFile(path.join(__dirname, "setup.html"));
});

// External JS for setup.html (CSP-compliant — no inline handlers)
app.get("/setup-init.js", (req, res) => {
  res.setHeader("Content-Type", "application/javascript");
  res.sendFile(path.join(__dirname, "setup-init.js"));
});


// =====================
// START SERVER
// =====================
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log("Storage Admin API running on port", PORT);
  watchdog.startWatchdog();
  projectWatchdog.startProjectWatchdog();
  if (cloudflareManager && cloudflareManager.autoFixLocalhost) {
    cloudflareManager.autoFixLocalhost();
  }
  if (sleepWakeManager && sleepWakeManager.initSleepWakeManager) {
    sleepWakeManager.initSleepWakeManager();
  }
});

// Prevent 502 Bad Gateway errors for long/large uploads
server.keepAliveTimeout = 0;
server.headersTimeout = 0;
server.timeout = 0;

// =====================
// WEBSOCKET TERMINAL
// =====================
try {
  const WebSocket = require("ws");
  const pty = require("node-pty");

  const wss = new WebSocket.Server({ noServer: true });
  const appPushWss = new WebSocket.Server({ noServer: true });

  server.on("upgrade", async (request, socket, head) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    
    // Handle Custom Push Notification WebSockets
    if (url.pathname.startsWith("/api/apps/") && url.pathname.endsWith("/ws")) {
      appPushWss.handleUpgrade(request, socket, head, (ws) => {
        const parts = url.pathname.split('/');
        ws.appId = parts[3]; 
        appPushWss.emit("connection", ws, request);
      });
      return;
    }

    // Only handle /terminal upgrades beyond this point
    if (url.pathname !== "/terminal") {
      socket.destroy();
      return;
    }

    // Authenticate via token query param
    const token = url.searchParams.get("token");
    if (!token) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET || "default_secret");
      const dbData = readDb();
      const authorizedEmails = dbData.settings?.allowedEmails?.length
        ? dbData.settings.allowedEmails
        : ["setupg98@gmail.com", "support@subhanh.com", "support@subhan.tech"];
      if (!authorizedEmails.includes(decoded.email)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    } catch {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  wss.on("connection", (ws) => {
    console.log("🖥️  Terminal WebSocket connected");

    const shell = process.platform === "win32" ? "ssh.exe" : "ssh";
    const args = ["subhan@10.0.0.31"];
    
    const ptyProcess = pty.spawn(shell, args, {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: process.env.HOME || process.cwd(),
      env: process.env,
    });

    ptyProcess.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "output", data }));
      }
    });

    ptyProcess.onExit(({ exitCode }) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "exit", exitCode }));
        ws.close();
      }
    });

    ws.on("message", (msg) => {
      try {
        const parsed = JSON.parse(msg.toString());
        if (parsed.type === "input") {
          ptyProcess.write(parsed.data);
        } else if (parsed.type === "resize") {
          ptyProcess.resize(parsed.cols, parsed.rows);
        }
      } catch {
        // Ignore malformed messages
      }
    });

    ws.on("close", () => {
      console.log("🖥️  Terminal WebSocket disconnected");
      try { ptyProcess.kill(); } catch {}
    });
  });

  appPushWss.on("connection", (ws) => {
    ws.on("message", (msg) => {
      try {
        const data = JSON.parse(msg.toString());
        if (data.type === "register") {
          ws.fcmToken = data.token; 
          appsEngine.registerDevice(ws.appId, data.token, data.deviceName || "WebSocket Device");
        }
      } catch (e) {}
    });
  });

  global.sendWSNotification = (appId, title, body, targetToken, icon) => {
    let count = 0;
    appPushWss.clients.forEach(client => {
      if (client.readyState === WebSocket.OPEN && client.appId === appId) {
        if (targetToken && client.fcmToken !== targetToken) return;
        client.send(JSON.stringify({ type: "push_notification", title, body, icon: icon || "ic_dialog_email" }));
        count++;
      }
    });
    return { success: true, message: `Sent to ${count} active devices over WebSocket` };
  };

  console.log("⚡ WebSocket terminal server initialized on /terminal");
  console.log("⚡ Custom Push Notification WebSocket initialized on /api/apps/:appId/ws");
} catch (e) {
  console.warn("⚠️  WebSocket terminal disabled (node-pty or ws not installed):", e.message);
  console.warn("   To enable: npm install ws node-pty");
}

