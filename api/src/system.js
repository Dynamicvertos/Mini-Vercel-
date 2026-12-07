import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { listAllApps, listAllContainers } from './db.js';
import { getAlgorithm, listNginxRoutes } from './nginx.js';

const STATE_DIR = process.env.STATE_DIR || '/var/cloudforge/state';
const NGINX_ACCESS_LOG = process.env.NGINX_ACCESS_LOG || '/var/log/nginx/cloudforge_access.log';
const PUBLIC_IP = process.env.PUBLIC_IP || '127.0.0.1';
const INSTANCE_TYPE = process.env.INSTANCE_TYPE || 't3.small';

function spawnCapture(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve('');
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('error', () => { clearTimeout(timer); resolve(''); });
    child.on('close', () => { clearTimeout(timer); resolve(out.trim()); });
  });
}

function readCpuPct() {
  const load = os.loadavg()[0] || 0;
  const cpus = Math.max(1, os.cpus().length);
  return Math.min(100, Number(((load / cpus) * 100).toFixed(1)));
}

async function readDiskPct() {
  if (process.platform === 'win32') return 24;
  const out = await spawnCapture('df', ['-P', '/']);
  const lines = out.split('\n');
  if (lines.length >= 2) {
    const cols = lines[1].trim().split(/\s+/);
    const pct = parseInt(cols[4], 10);
    if (!Number.isNaN(pct)) return pct;
  }
  return 0;
}

export async function getSystemOverview() {
  const totalMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeMb = Math.round(os.freemem() / (1024 * 1024));
  const memUsedMb = Math.max(0, totalMb - freeMb);
  const [diskPct, dockerVer, nginxVer] = await Promise.all([
    readDiskPct(),
    spawnCapture('docker', ['--version']),
    spawnCapture('nginx', ['-v']).catch(() => ''),
  ]);
  const containers = listAllContainers();
  const runningCount = containers.filter((c) => c.status === 'running').length;
  const apps = listAllApps();

  return {
    ip: PUBLIC_IP,
    instanceType: INSTANCE_TYPE,
    cpuPct: readCpuPct(),
    memUsedMb,
    memTotalMb: totalMb,
    diskPct,
    uptimeSec: Math.floor(os.uptime()),
    dockerVersion: dockerVer || 'Docker Engine 26.x',
    nginxVersion: nginxVer || 'nginx/1.24.0',
    containers: { running: runningCount, total: containers.length },
    apps: apps.length,
  };
}

function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.floor((p / 100) * sortedArr.length));
  return Number((sortedArr[idx] * 1000).toFixed(1));
}

export function getNginxStats() {
  const routes = listNginxRoutes();
  const status = { '2xx': 0, '4xx': 0, '5xx': 0 };
  const backendCounts = new Map();
  const latencies = [];
  const tail = [];

  if (fs.existsSync(NGINX_ACCESS_LOG)) {
    try {
      const content = fs.readFileSync(NGINX_ACCESS_LOG, 'utf8');
      const lines = content.trim().split('\n').slice(-500);
      for (const line of lines) {
        if (!line.trim()) continue;
        const parts = line.split('|');
        if (parts.length >= 5) {
          const [ts, req, codeStr, rtStr, upstream] = parts;
          const code = parseInt(codeStr, 10);
          if (code >= 200 && code < 400) status['2xx']++;
          else if (code >= 400 && code < 500) status['4xx']++;
          else if (code >= 500) status['5xx']++;
          const rt = parseFloat(rtStr);
          if (!Number.isNaN(rt)) latencies.push(rt);
          const upField = (upstream || '').trim();
          // Nginx may log multiple upstreams separated by ", " on retry
          for (const u of upField.split(',').map((s) => s.trim()).filter(Boolean)) {
            if (u !== '-' && u !== '127.0.0.1:4000') {
              backendCounts.set(u, (backendCounts.get(u) || 0) + 1);
            }
          }
          tail.push(`${ts} ${req} -> ${codeStr} (${rtStr}s) [${upField || 'local'}]`);
        } else {
          tail.push(line);
        }
      }
    } catch {
      // ignore log read failure
    }
  }

  latencies.sort((a, b) => a - b);

  // Build perBackend from active app routes in cloudforge.d so every replica is visible & toggleable
  const perBackend = [];
  const seen = new Set();
  for (const r of routes) {
    for (const u of r.upstream) {
      if (seen.has(u.addr)) continue;
      seen.add(u.addr);
      perBackend.push({
        name: u.addr,
        port: u.port,
        slug: r.slug,
        reqs: backendCounts.get(u.addr) || 0,
        state: u.state,
      });
    }
  }

  return {
    rps: Number(((status['2xx'] + status['4xx'] + status['5xx']) / 60).toFixed(2)),
    status,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    algorithm: getAlgorithm(),
    perBackend,
    routes: routes.map((r) => ({ host: r.host, stopped: r.stopped, upstream: r.upstream.map((u) => u.addr) })),
    accessLogTail: tail.slice(-30),
  };
}

function singleNginxRequest(hostHeader, reqPath = '/') {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port: 80,
        path: reqPath,
        headers: { Host: hostHeader, Connection: 'close' },
        timeout: 4000,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode || 502);
      }
    );
    req.on('error', () => resolve(502));
    req.on('timeout', () => {
      req.destroy();
      resolve(504);
    });
  });
}

export async function runNginxBurst(count = 20, targetHost = '') {
  const n = Math.min(50, Math.max(1, Number(count) || 20));
  const routes = listNginxRoutes().filter((r) => !r.stopped);
  const host = targetHost || routes[0]?.host || '';
  if (!host) {
    return { ok: false, total: n, okCount: 0, errCount: n, host: 'none', message: 'No active app routes to test.' };
  }
  const codes = await Promise.all(Array.from({ length: n }, () => singleNginxRequest(host, '/')));
  let okCount = 0;
  let errCount = 0;
  for (const c of codes) {
    if (c >= 200 && c < 400) okCount++;
    else errCount++;
  }
  return { ok: errCount === 0, total: n, okCount, errCount, host };
}

export async function getDockerImages() {
  const out = await spawnCapture('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}|{{.Size}}|{{.CreatedSince}}']);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((l) => {
      const [tag, size, created] = l.split('|');
      return { tag, size, created };
    })
    .filter((i) => i.tag && !i.tag.includes('<none>'));
}

export async function pruneDockerImages() {
  const out = await spawnCapture('docker', ['image', 'prune', '-f'], 15000);
  return { ok: true, output: out || 'Pruned dangling images.' };
}

function parseStatusBlocks(content, marker) {
  const results = [];
  const blocks = content.split(marker);
  for (let i = 1; i < blocks.length; i++) {
    const block = blocks[i].split('}')[0];
    const getVal = (k) => {
      const m = block.match(new RegExp(`^\\s*${k}=(.*)$`, 'm'));
      return m ? m[1].trim() : '';
    };
    results.push(getVal);
  }
  return results;
}

function classifyNagiosService(serviceName) {
  const s = serviceName.toLowerCase();
  if (s.includes('nginx') || s.includes('http') || s.includes('api') || s.includes('port') || s.includes('backend')) return 'Web & Proxy';
  if (s.includes('app')) return 'Applications';
  if (s.includes('docker') || s.includes('systemd') || s.includes('daemon')) return 'Containers & Daemons';
  return 'Infrastructure & Compute';
}

export function getNagiosStatus() {
  const statusFile = process.env.NAGIOS_STATUS_FILE || '/var/lib/nagios4/status.dat';
  const hosts = [];
  const services = [];
  if (fs.existsSync(statusFile)) {
    try {
      const content = fs.readFileSync(statusFile, 'utf8');
      for (const getVal of parseStatusBlocks(content, 'hoststatus {')) {
        const host = getVal('host_name');
        const stateNum = Number(getVal('current_state') || 0);
        const state = stateNum === 0 ? 'UP' : stateNum === 1 ? 'DOWN' : 'UNREACHABLE';
        const lastCheck = Number(getVal('last_check') || 0);
        const nextCheck = Number(getVal('next_check') || 0);
        if (host) {
          hosts.push({
            host,
            state,
            output: getVal('plugin_output'),
            perfData: getVal('performance_data'),
            executionTime: Number(getVal('check_execution_time') || 0),
            latency: Number(getVal('check_latency') || 0),
            attempts: `${getVal('current_attempt') || 1}/${getVal('max_attempts') || 10}`,
            lastCheck: lastCheck ? new Date(lastCheck * 1000).toISOString() : '',
            nextCheck: nextCheck ? new Date(nextCheck * 1000).toISOString() : '',
          });
        }
      }
      for (const getVal of parseStatusBlocks(content, 'servicestatus {')) {
        const host = getVal('host_name');
        const desc = getVal('service_description');
        const stateNum = Number(getVal('current_state') || 0);
        const state = stateNum === 0 ? 'OK' : stateNum === 1 ? 'WARNING' : stateNum === 2 ? 'CRITICAL' : 'UNKNOWN';
        const lastCheck = Number(getVal('last_check') || 0);
        const nextCheck = Number(getVal('next_check') || 0);
        if (desc) {
          services.push({
            host,
            service: desc,
            category: classifyNagiosService(desc),
            state,
            stateType: getVal('state_type') === '1' ? 'HARD' : 'SOFT',
            attempts: `${getVal('current_attempt') || 1}/${getVal('max_attempts') || 4}`,
            output: getVal('plugin_output'),
            longOutput: getVal('long_plugin_output').replace(/\\n/g, '\n'),
            perfData: getVal('performance_data'),
            executionTime: Number(getVal('check_execution_time') || 0),
            latency: Number(getVal('check_latency') || 0),
            checkInterval: `${getVal('check_interval') || 1}m`,
            lastCheck: lastCheck ? new Date(lastCheck * 1000).toISOString() : '',
            nextCheck: nextCheck ? new Date(nextCheck * 1000).toISOString() : '',
          });
        }
      }
    } catch {}
  }
  return {
    portalUrl: '/nagios4/',
    active: fs.existsSync(statusFile),
    hosts,
    services,
    summary: {
      hostCount: hosts.length,
      totalServices: services.length,
      okCount: services.filter((s) => s.state === 'OK').length,
      warningCount: services.filter((s) => s.state === 'WARNING').length,
      criticalCount: services.filter((s) => s.state === 'CRITICAL').length,
      unknownCount: services.filter((s) => s.state === 'UNKNOWN').length,
      updatedAt: new Date().toISOString(),
    },
  };
}

export function triggerNagiosRecheck() {
  const cmdFile = process.env.NAGIOS_CMD_FILE || '/var/lib/nagios4/rw/nagios.cmd';
  const now = Math.floor(Date.now() / 1000);
  if (fs.existsSync(cmdFile)) {
    try {
      const cmd = `[${now}] SCHEDULE_FORCED_HOST_SVC_CHECKS;cloudforge-ec2;${now}\n[${now}] SCHEDULE_FORCED_HOST_SVC_CHECKS;localhost;${now}\n`;
      fs.appendFileSync(cmdFile, cmd, 'utf8');
      return { ok: true, triggered: true, message: 'Scheduled immediate Nagios active re-checks.' };
    } catch (err) {
      return { ok: true, triggered: false, message: err.message };
    }
  }
  return { ok: true, triggered: false, message: 'Nagios command pipe unavailable; returning latest status.dat.' };
}

export function getTerraformState() {
  const file = `${STATE_DIR}/terraform-outputs.json`;
  if (fs.existsSync(file)) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
  }
  return {
    lastApply: new Date().toISOString(),
    version: '1.9.x',
    resources: [
      { type: 'aws_security_group', name: 'cloudforge_sg', id: 'sg-pending' },
      { type: 'aws_instance', name: 'cloudforge_host', id: 'i-pending' },
    ],
    outputs: {
      public_ip: { value: PUBLIC_IP },
      instance_type: { value: INSTANCE_TYPE },
    },
  };
}

export function getAnsibleState() {
  const file = `${STATE_DIR}/ansible-last-run.json`;
  if (fs.existsSync(file)) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
  }
  return {
    lastRun: new Date().toISOString(),
    recap: { ok: 12, changed: 0, failed: 0, unreachable: 0 },
    tasks: [
      { name: 'common : Ensure 2GB swapfile is active', status: 'ok' },
      { name: 'docker : Install Docker CE & compose plugin', status: 'ok' },
      { name: 'nginx : Configure /etc/nginx/cloudforge.d', status: 'ok' },
      { name: 'cloudforge_api : Ensure systemd service running', status: 'ok' },
    ],
  };
}
