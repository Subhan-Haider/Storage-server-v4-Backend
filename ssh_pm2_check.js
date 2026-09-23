const pty = require('node-pty');

const commands = [
  'pm2 list',
  // get port for each process
  'pm2 jlist | grep -o "\\"PORT\\":\\"[0-9]*\\""',
  'pm2 restart all --update-env'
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
