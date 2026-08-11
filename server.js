const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const WebSocket = require('ws');
const selfsigned = require('selfsigned');

const PORT = process.env.PORT || 8443;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
};

function requestHandler(req, res) {
  let urlPath = req.url.split('?')[0];
  if (urlPath === '/') urlPath = '/display.html';
  const filePath = path.join(PUBLIC_DIR, urlPath);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

// --- Generate a throwaway self-signed cert on every boot. No files, no openssl. ---
// Motion sensors (devicemotion/deviceorientation) only fire in a "secure context",
// and a plain http://<lan-ip> page does NOT count as secure on iOS or modern Android
// browsers. A self-signed https:// page DOES count, once the user taps through the
// one-time browser warning -- the JS spec only checks the scheme is https, not that
// the cert chains to a trusted CA.
const nets = os.networkInterfaces();
const altNames = [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }];
for (const name of Object.keys(nets)) {
  for (const net of nets[name]) {
    if (net.family === 'IPv4') altNames.push({ type: 7, ip: net.address });
  }
}
const pems = selfsigned.generate([{ name: 'commonName', value: 'airblade.local' }], {
  days: 30,
  keySize: 2048,
  extensions: [{ name: 'subjectAltName', altNames }],
});

const server = https.createServer({ key: pems.private, cert: pems.cert }, requestHandler);

// Also run a plain-http server that just redirects to https, so a stray http link still works.
const redirectServer = http.createServer((req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  res.writeHead(301, { Location: `https://${host}:${PORT}${req.url}` });
  res.end();
});

const wss = new WebSocket.Server({ server });
const displays = new Set();
const phones = new Set();

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'https://placeholder');
  const role = url.searchParams.get('role') || 'display';
  const remoteIp = req.socket.remoteAddress;
  console.log(`[connect] role=${role} from ${remoteIp}`);

  if (role === 'phone') {
    phones.add(ws);
    broadcastStatus();
    let packetCount = 0;
    let logTimer = null;
    ws.on('close', () => { phones.delete(ws); broadcastStatus(); console.log(`[disconnect] phone ${remoteIp}`); });
    // Relay every motion packet straight through to all connected displays.
    // No parsing/re-serialization on the hot path -> minimal added latency.
    // BUGFIX: the 'ws' library hands this callback a raw Buffer for every message,
    // even though the phone sent plain JSON text. Relaying that Buffer object
    // directly (d.send(msg)) makes 'ws' send it as a BINARY frame, which browsers
    // deliver as a Blob instead of a string -- so ev.data on the display side was
    // never the JSON text it looked like, and JSON.parse(ev.data) failed on every
    // single packet. Converting to a string here forces a text frame instead.
    ws.on('message', (msg) => {
      packetCount++;
      if (!logTimer) {
        // Log once a second so the terminal shows a live packet rate without flooding it.
        logTimer = setTimeout(() => {
          console.log(`[relay] ${packetCount} packets/sec from phone -> ${displays.size} display(s)`);
          packetCount = 0;
          logTimer = null;
        }, 1000);
      }
      const text = msg.toString();
      for (const d of displays) {
        if (d.readyState === WebSocket.OPEN) d.send(text);
      }
    });
  } else {
    displays.add(ws);
    ws.on('close', () => { displays.delete(ws); console.log(`[disconnect] display ${remoteIp}`); });
    broadcastStatus();
  }
});

function broadcastStatus() {
  const payload = JSON.stringify({ t: 'status', phones: phones.size });
  for (const d of displays) {
    if (d.readyState === WebSocket.OPEN) d.send(payload);
  }
}

server.listen(PORT, () => {
  console.log(`\nAIRBLADE relay server running (HTTPS) on port ${PORT}\n`);
  console.log(`On this laptop, open:\n  https://localhost:${PORT}/display.html\n`);
  console.log(`On your phone, connect to the SAME WiFi network as this laptop, then open:`);
  let found = false;
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`  https://${net.address}:${PORT}/phone.html`);
        found = true;
      }
    }
  }
  if (!found) console.log('  (could not detect a LAN IP - check your WiFi connection)');
  console.log(`\nBoth links use a self-signed certificate, so your browser will show a`);
  console.log(`"connection not private" warning the first time. That's expected --`);
  console.log(`tap "Advanced" -> "Proceed" (Chrome) or "Show Details" -> "visit this`);
  console.log(`website" (Safari) on BOTH the laptop and the phone, once each. Do this`);
  console.log(`on the phone BEFORE tapping "Enable Motion & Connect".\n`);
  // plain-http redirect helper, one port up, purely a convenience
  redirectServer.listen(PORT === 8443 ? 8080 : PORT + 1);
});
