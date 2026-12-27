const ROLE_FLAG = '--role';
const argv = process.argv.slice(2);
let role = '';

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === ROLE_FLAG) {
    role = String(argv[i + 1] || '').toLowerCase();
    argv.splice(i, 2);
    break;
  }
  if (arg.startsWith(`${ROLE_FLAG}=`)) {
    role = arg.slice(ROLE_FLAG.length + 1).toLowerCase();
    argv.splice(i, 1);
    break;
  }
}

if (!['panel', 'gateway', 'control'].includes(role)) {
  console.error('usage: panel.exe app.bundle.cjs --role panel|gateway|control [args]');
  process.exit(2);
}

process.env.PANEL_ROLE = role;
process.argv = [process.argv[0], process.argv[1], ...argv];

async function run() {
  if (role === 'panel') {
    await import('./panel.mjs');
  } else if (role === 'gateway') {
    await import('./gateway.mjs');
  } else {
    await import('../tools/control.mjs');
  }
}

run().catch((err) => {
  console.error(`app: ${err.stack || err.message}`);
  process.exit(1);
});
