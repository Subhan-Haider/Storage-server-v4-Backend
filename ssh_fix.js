const pty = require('node-pty');

const ptyProcess = pty.spawn('ssh.exe', ['subhan@10.0.0.31'], {
  name: 'xterm-color',
  cols: 220,
  rows: 30,
  cwd: process.env.USERPROFILE,
  env: process.env
});

let sentPassword = false;
let loggedIn = false;
let done = false;

ptyProcess.on('data', function(data) {
  process.stdout.write(data);

  if (data.toLowerCase().includes('password:') && !sentPassword) {
    ptyProcess.write('subhan\n');
    sentPassword = true;
  }

  if ((data.includes('$') || data.includes('#')) && sentPassword && !loggedIn) {
    loggedIn = true;
    setTimeout(() => {
      ptyProcess.write('pm2 restart cloud-backend && pm2 save && echo "=== DONE ==="\n');
    }, 500);
  }

  if (data.includes('=== DONE ===') && !done) {
    done = true;
    console.log('\n✅ cloud-backend restarted and saved!');
    setTimeout(() => { ptyProcess.write('exit\n'); setTimeout(() => process.exit(0), 500); }, 500);
  }
});

ptyProcess.on('exit', () => process.exit(0));
setTimeout(() => process.exit(1), 60000);
