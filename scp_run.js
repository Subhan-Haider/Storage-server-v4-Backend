const pty = require('node-pty');
const localFile = process.argv[2];
const remoteDest = process.argv[3];

const ptyProcess = pty.spawn('scp.exe', [localFile, `subhan@10.0.0.31:${remoteDest}`], {
  name: 'xterm-color', cols: 200, rows: 30,
  cwd: process.env.USERPROFILE, env: process.env
});

let sentPassword = false;

ptyProcess.on('data', function(data) {
  process.stdout.write(data);
  if (data.toLowerCase().includes('password:') && !sentPassword) {
    ptyProcess.write('subhan\n'); sentPassword = true;
  }
});

ptyProcess.on('exit', (code) => {
  console.log(`SCP finished with code ${code}`);
  process.exit(code);
});
setTimeout(() => process.exit(1), 30000);
