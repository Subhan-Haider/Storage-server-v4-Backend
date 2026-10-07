const pty = require('node-pty');
const cmdArg = process.argv[2] || 'ls -la';
const commands = [cmdArg];

const ptyProcess = pty.spawn('ssh.exe', ['subhan@10.0.0.31'], {
  name: 'xterm-color', cols: 200, rows: 30,
  cwd: process.env.USERPROFILE, env: process.env
});

let sentPassword = false, loggedIn = false, cmdIndex = 0, done = false;

function sendNext() {
  if (cmdIndex >= commands.length) {
    done = true;
    ptyProcess.write('exit\n');
    setTimeout(() => process.exit(0), 1000);
    return;
  }
  const cmd = commands[cmdIndex++];
  ptyProcess.write(cmd + '\n');
}

let outputStr = "";
ptyProcess.on('data', function(data) {
  process.stdout.write(data);
  outputStr += data;
  if (data.toLowerCase().includes('password:') && !sentPassword) {
    ptyProcess.write('subhan\n'); sentPassword = true; return;
  }
  if (sentPassword && !loggedIn && (data.includes('subhan@subhan') || data.includes('$ '))) {
    loggedIn = true;
    setTimeout(sendNext, 500);
    return;
  }
  if (loggedIn && !done && (data.includes('subhan@subhan') || data.match(/\$\s*$/))) {
    setTimeout(sendNext, 500);
  }
});

ptyProcess.on('exit', () => process.exit(0));
setTimeout(() => process.exit(1), 30000);
