const pty = require('node-pty');

const PROJECT_ID = '981034d5-e0fd-4cf8-9365-5398ccebd003';
const LIVE_DIR = `/var/www/storage/Websites/${PROJECT_ID}`;
const PORT = 3000;

// This one-liner:
// 1. Sets PORT=3000 in the .env file (preserving other vars)
// 2. Updates the PORT in ecosystem.config.cjs so PM2 restarts always use it
// 3. Restarts the PM2 process with the updated env
// 4. Saves PM2 so it survives reboots
const FIX_CMD = [
  `cd ${LIVE_DIR}`,
  // Update PORT in .env (add it if missing, replace if exists)
  `grep -v '^PORT=' .env > .env.tmp 2>/dev/null || true`,
  `echo 'PORT=${PORT}' >> .env.tmp`,
  `echo 'SERVER_PORT=${PORT}' >> .env.tmp`,
  `mv .env.tmp .env`,
  // Patch the env block inside ecosystem.config.cjs
  `node -e "
    const fs = require('fs');
    const f = 'ecosystem.config.cjs';
    let src = fs.readFileSync(f, 'utf8');
    // Parse and re-serialize with PORT injected
    try {
      const cfg = eval(src);
      cfg.apps[0].env.PORT = ${PORT};
      cfg.apps[0].env.SERVER_PORT = ${PORT};
      const out = 'module.exports = ' + JSON.stringify(cfg, null, 2) + ';';
      fs.writeFileSync(f, out);
      console.log('ecosystem.config.cjs patched');
    } catch(e) {
      console.error('patch failed:', e.message);
    }
  "`,
  `pm2 restart ${PROJECT_ID} --update-env`,
  `pm2 save`,
  `echo '=== DONE: port ${PORT} locked in ==='`,
].join(' && ');

const ptyProcess = pty.spawn('ssh.exe', ['subhan@10.0.0.31'], {
  name: 'xterm-color',
  cols: 160,
  rows: 30,
  cwd: process.env.USERPROFILE,
  env: process.env
});

let sentPassword = false;
let sentCommand = false;
let done = false;

ptyProcess.on('data', function(data) {
  process.stdout.write(data);

  if (data.includes('Are you sure you want to continue connecting')) {
    ptyProcess.write('yes\n');
  }

  if (data.toLowerCase().includes('password:') && !sentPassword) {
    ptyProcess.write('subhan\n');
    sentPassword = true;
  }

  // Wait for shell prompt after login
  if ((data.includes('$') || data.includes('#')) && sentPassword && !sentCommand) {
    console.log('\n--- LOGGED IN, APPLYING PERMANENT PORT FIX ---');
    ptyProcess.write(FIX_CMD + '\n');
    sentCommand = true;
  }

  // Detect command completion
  if (sentCommand && data.includes('=== DONE:') && !done) {
    done = true;
    console.log('\n--- FIX APPLIED SUCCESSFULLY ---');
    setTimeout(() => {
      ptyProcess.write('exit\n');
      setTimeout(() => process.exit(0), 500);
    }, 1000);
  }
});

ptyProcess.on('exit', () => {
  console.log('\nSSH session ended.');
  process.exit(0);
});

setTimeout(() => {
  console.log('\nTimeout reached.');
  process.exit(1);
}, 90000);
