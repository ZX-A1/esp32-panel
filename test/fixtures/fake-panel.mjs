// Test-only panel child: sends the same IPC ready message as panel.mjs and
// stays alive until the gateway closes the session.
process.send?.({
  type: 'ready',
  port: 0,
  pipe: `\\\\.\\pipe\\fake-panel-${process.pid}`,
  pid: process.pid,
});

setInterval(() => {}, 1000);
