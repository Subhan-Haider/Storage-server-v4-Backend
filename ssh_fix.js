const pty = require('node-pty');
const fs = require('fs');
const path = require('path');

const REMOTE_PATH = '/home/subhan/Storage-V6/backend/deployment_engine.js';
const LOCAL_FILE = path.join(__dirname, 'deployment_engine.js');

// Read local file and base64-encode it to safely transfer over SSH
const fileContent = fs.readFileSync(LOCAL_FILE);
const b64 = fileContent.toString('base64');

// Split into chunks to avoid command line length limits
const CHUNK_SIZE = 4000;
const chunks = [];
for (let i = 0; i < b64.length; i += CHUNK_SIZE) {
  chunks.push(b64.slice(i, i + CHUNK_SIZE));
}

console.log(`File size: ${fileContent.length} bytes, ${chunks.length} chunks to transfer`);

const ptyProcess = pty.spawn('ssh.exe', ['subhan@10.0.0.31'], {
  name: 'xterm-color',
  cols: 220,
  rows: 30,
  cwd: process.env.USERPROFILE,
  env: process.env
});

let sentPassword = false;
let loggedIn = false;
let chunkIndex = 0;
let done = false;

function sendChunks() {
  if (chunkIndex >= chunks.length) {
    console.log('\n--- All chunks sent, decoding on server ---');
    setTimeout(() => {
      ptyProcess.write(`base64 -d /tmp/de_transfer.b64 > "${REMOTE_PATH}" && echo "=== TRANSFER_OK ===" || echo "=== TRANSFER_FAILED ==="\n`);
    }, 500);
    return;
  }
  const chunk = chunks[chunkIndex];
  process.stdout.write(`\rSending chunk ${chunkIndex + 1}/${chunks.length}...`);
  ptyProcess.write(`printf '%s' '${chunk}' >> /tmp/de_transfer.b64\n`);
  chunkIndex++;
  setTimeout(sendChunks, 50);
}

ptyProcess.on('data', function(data) {
  // Show important output only
  if (data.includes('===') || (!loggedIn && !data.includes('printf'))) {
    process.stdout.write(data);
  }

  if (data.toLowerCase().includes('password:') && !sentPassword) {
    ptyProcess.write('subhan\n');
    sentPassword = true;
  }

  if ((data.includes('$') || data.includes('#')) && sentPassword && !loggedIn) {
    loggedIn = true;
    console.log('\n--- LOGGED IN, STARTING TRANSFER ---');
    setTimeout(() => {
      // Clear temp file first
      ptyProcess.write(`printf '' > /tmp/de_transfer.b64\n`);
      setTimeout(sendChunks, 300);
    }, 500);
  }

  if (data.includes('=== TRANSFER_OK ===') && !done) {
    done = true;
    console.log('\n✅ File transferred successfully!');
    console.log('Restarting the backend (zero-login-sync-server)...');
    setTimeout(() => {
      // Find and restart the PM2 process that runs deployment_engine
      ptyProcess.write(`cd /home/subhan/Storage-V6 && pm2 restart zero-login-sync-server 2>/dev/null || pm2 restart server 2>/dev/null || pm2 list | head -5 && echo "=== RESTART_DONE ==="\n`);
    }, 500);
  }

  if (data.includes('=== TRANSFER_FAILED ===') && !done) {
    done = true;
    console.error('\n❌ Transfer failed!');
    ptyProcess.write('exit\n');
    setTimeout(() => process.exit(1), 500);
  }

  if (data.includes('=== RESTART_DONE ===')) {
    console.log('\n✅ Done! deployment_engine.js updated and server restarted.');
    setTimeout(() => {
      ptyProcess.write('exit\n');
      setTimeout(() => process.exit(0), 500);
    }, 500);
  }
});

ptyProcess.on('exit', () => {
  console.log('\nSSH session ended.');
  process.exit(0);
});

setTimeout(() => {
  console.log('\nTimeout reached.');
  process.exit(1);
}, 180000);
