// Deploy updated backend files to all server instances
const { execSync } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SSH_HOST = 'subhan@10.0.0.31';
const SSH_PASS = 'subhan';

// Files to copy: [localRelative, remoteDestDir, ...]
const deployments = [
  // Storage-V6
  { local: 'backend/server.js',             remote: '/home/subhan/Storage-V6/backend/server.js' },
  { local: 'backend/cloudflare_manager.js', remote: '/home/subhan/Storage-V6/backend/cloudflare_manager.js' },
  { local: 'backend/deployment_engine.js',  remote: '/home/subhan/Storage-V6/backend/deployment_engine.js' },
  { local: 'backend/system_config.js',      remote: '/home/subhan/Storage-V6/backend/system_config.js' },
  // Cloud-backend
  { local: 'backend/server.js',             remote: '/home/subhan/Cloud-backend/server.js' },
  { local: 'backend/cloudflare_manager.js', remote: '/home/subhan/Cloud-backend/cloudflare_manager.js' },
  { local: 'backend/deployment_engine.js',  remote: '/home/subhan/Cloud-backend/deployment_engine.js' },
  { local: 'backend/system_config.js',      remote: '/home/subhan/Cloud-backend/system_config.js' },
];

const pty = require('node-pty');

function scpFile(localPath, remotePath) {
  return new Promise((resolve, reject) => {
    const proc = pty.spawn('scp.exe', [localPath, `${SSH_HOST}:${remotePath}`], {
      name: 'xterm-color', cols: 200, rows: 30,
      cwd: process.env.USERPROFILE, env: process.env
    });
    let sent = false;
    proc.on('data', (d) => {
      process.stdout.write(d);
      if (d.toLowerCase().includes('password:') && !sent) { proc.write(SSH_PASS + '\n'); sent = true; }
    });
    proc.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`SCP failed (${code}) for ${localPath}`)));
    setTimeout(() => reject(new Error('SCP timeout')), 30000);
  });
}

(async () => {
  for (const { local, remote } of deployments) {
    const fullLocal = path.join(ROOT, local);
    console.log(`Copying ${local} -> ${remote}`);
    try {
      await scpFile(fullLocal, remote);
      console.log('  OK');
    } catch (e) {
      console.error('  ERROR:', e.message);
    }
  }
  console.log('\nAll files deployed. Restarting PM2...');
  
  // Restart via ssh_run
  const sshRun = require('./ssh_run');
})();
