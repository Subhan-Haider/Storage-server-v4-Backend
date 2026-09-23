const pty = require('node-pty');

const LIVE_DIR = `/var/www/storage/Websites/53f26e07-3879-484f-ba78-5e055e2a0965`;

const commands = [
  // Find vault.db anywhere in project
  `find ${LIVE_DIR} -name '*.db' 2>/dev/null; find /tmp -name 'vault.db' 2>/dev/null`,
  // Check ecosystem.config.cjs to see env and cwd
  `cat ${LIVE_DIR}/ecosystem.config.cjs | head -40`,
  // Update ecosystem.config.cjs to include DATABASE_URL and ensure cwd is set
  `node -e "
    const fs = require('fs');
    const p = '${LIVE_DIR}/ecosystem.config.cjs';
    let src = fs.readFileSync(p, 'utf8');
    // Add DATABASE_URL to env if not present
    if (!src.includes('DATABASE_URL')) {
      src = src.replace(/(env:\\s*\\{[^}]*)(})/s, (m, before, end) => {
        return before + '\\n    DATABASE_URL: \\\"file:${LIVE_DIR}/vault.db\\\",\\n  ' + end;
      });
      // Also ensure cwd is set
      if (!src.includes('cwd:')) {
        src = src.replace(/(script:\\s*[^,]+,)/, '\$1\\n    cwd: \\\"${LIVE_DIR}\\\",');
      }
      fs.writeFileSync(p, src);
      console.log('ecosystem updated');
    } else {
      console.log('DATABASE_URL already in ecosystem');
    }
    console.log(fs.readFileSync(p, 'utf8'));
  "`,
  // Restart with --update-env to pick up new .env
  `cd ${LIVE_DIR} && pm2 restart 53f26e07-3879-484f-ba78-5e055e2a0965 --update-env && sleep 5`,
  // Test health
  `curl -s http://127.0.0.1:4000/api/health`,
  `echo ""`,
  // Also check if DB file was created
  `find ${LIVE_DIR} -name '*.db' 2>/dev/null`,
];

const ptyProcess = pty.spawn('ssh.exe', ['subhan@10.0.0.31'], {
  name: 'xterm-color', cols: 200, rows: 30,
  cwd: process.env.USERPROFILE, env: process.env
});

let sentPassword = false, loggedIn = false, cmdIndex = 0, done = false;

function sendNext() {
  if (cmdIndex >= commands.length) {
    done = true;
    ptyProcess.write('exit\n');
    setTimeout(() => process.exit(0), 500);
    return;
  }
  const cmd = commands[cmdIndex++];
  console.log('\n--- CMD ' + cmdIndex + ' ---');
  ptyProcess.write(cmd + '\n');
}

ptyProcess.on('data', function(data) {
  process.stdout.write(data);
  if (data.toLowerCase().includes('password:') && !sentPassword) {
    ptyProcess.write('subhan\n'); sentPassword = true; return;
  }
  if (sentPassword && !loggedIn && (data.includes('subhan@subhan') || data.includes('$ '))) {
    loggedIn = true;
    setTimeout(sendNext, 600);
    return;
  }
  if (loggedIn && !done && (data.includes('subhan@subhan') || data.match(/\$\s*$/))) {
    setTimeout(sendNext, 300);
  }
});

ptyProcess.on('exit', () => process.exit(0));
setTimeout(() => process.exit(1), 90000);
