const os = require('os');
const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/health', (_req, res) => res.json({ ok: true, hostname: os.hostname() }));

app.get('/', (_req, res) => {
  res.send(`
    <html><body style="font-family:system-ui;background:#090d16;color:#f8fafc;padding:40px">
      <h1>CloudForge Node.js Sample App</h1>
      <p>Served by container: <strong>${os.hostname()}</strong></p>
      <p>Environment message: ${process.env.APP_GREETING || 'Hello from CloudForge!'}</p>
    </body></html>
  `);
});

app.listen(PORT, '0.0.0.0', () => console.log(`node-hello listening on ${PORT}`));
