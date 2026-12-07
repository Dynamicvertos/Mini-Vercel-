import { spawn } from 'node:child_process';
import {
  addEvent,
  createInitialStages,
  insertDeployment,
  listAllApps,
  listContainersByApp,
  listDeploymentsByApp,
  updateApp,
  upsertContainer,
} from './db.js';
import { enqueueDeployment } from './deployer.js';
import { randomId } from './crypto.js';

const unhealthyCounts = new Map();
const allDownCounts = new Map();
const inFlightGitShas = new Map();
let gitPollRunning = false;

function spawnJson(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(out.trim()));
  });
}

async function pollOnce() {
  try {
    const psOut = await spawnJson('docker', [
      'ps',
      '-a',
      '--filter',
      'label=cloudforge.app',
      '--format',
      '{{.Names}}|{{.State}}|{{.Image}}',
    ]);
    if (!psOut) return;

    const statsOut = await spawnJson('docker', [
      'stats',
      '--no-stream',
      '--format',
      '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}',
    ]);
    const statsMap = new Map();
    for (const line of statsOut.split(/\r?\n/)) {
      const [name, cpuStr, memStr] = line.split('|');
      if (!name) continue;
      const cpuPct = parseFloat((cpuStr || '0').replace('%', '')) || 0;
      const memMatch = (memStr || '').match(/([\d.]+)\s*(MiB|GiB|KiB)/i);
      let memMb = 0;
      if (memMatch) {
        const val = parseFloat(memMatch[1]);
        const unit = memMatch[2].toLowerCase();
        memMb = unit === 'gib' ? val * 1024 : unit === 'kib' ? val / 1024 : val;
      }
      statsMap.set(name.trim(), { cpuPct, memMb: Number(memMb.toFixed(1)) });
    }

    const apps = listAllApps();
    const bySlug = new Map(apps.map((a) => [a.slug, a]));

    for (const line of psOut.split(/\r?\n/)) {
      const [name, state, image] = line.split('|');
      if (!name) continue;
      const inspOut = await spawnJson('docker', [
        'inspect',
        '--format',
        '{{index .Config.Labels "cloudforge.app"}}|{{.RestartCount}}|{{.State.StartedAt}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}healthy{{end}}',
        name,
      ]);
      const [slug, restartsStr, startedAt, healthRaw] = inspOut.split('|');
      const app = bySlug.get(slug);
      if (!app) continue;

      const existing = listContainersByApp(app.id).find((c) => c.name === name);
      const restarts = parseInt(restartsStr || '0', 10) || 0;
      const prevRestarts = existing ? existing.restarts : 0;
      if (restarts > prevRestarts) {
        addEvent(app.id, 'warn', `Container ${name} crashed and restarted by policy (restarts=${restarts}).`);
      }

      const status = state === 'running' ? 'running' : state === 'restarting' ? 'restarting' : 'exited';
      const health = status !== 'running' ? 'unhealthy' : healthRaw === 'unhealthy' ? 'unhealthy' : 'healthy';

      if (health === 'unhealthy') {
        const count = (unhealthyCounts.get(name) || 0) + 1;
        unhealthyCounts.set(name, count);
        if (count >= 3) {
          addEvent(app.id, 'error', `Container ${name} unhealthy x3, restarting.`);
          unhealthyCounts.set(name, 0);
          await spawnJson('docker', ['restart', name]);
        }
      } else {
        unhealthyCounts.set(name, 0);
      }

      const st = statsMap.get(name) || { cpuPct: 0, memMb: 0 };
      upsertContainer({
        name,
        appId: app.id,
        image: image || existing?.image || '',
        status,
        health,
        hostPort: existing?.hostPort || 20000,
        cpuPct: st.cpuPct,
        memMb: st.memMb,
        restarts,
        startedAt: startedAt || existing?.startedAt || new Date().toISOString(),
      });
    }

    for (const app of apps) {
      if (app.status === 'stopped' || app.status === 'building') continue;
      const cList = listContainersByApp(app.id);
      if (!cList.length) continue;
      const anyUp = cList.some((c) => c.status === 'running' && c.health !== 'unhealthy');
      if (!anyUp) {
        const downStreak = (allDownCounts.get(app.id) || 0) + 1;
        allDownCounts.set(app.id, downStreak);
        if (downStreak >= 3 && app.status !== 'degraded') {
          updateApp(app.id, { status: 'degraded' });
          addEvent(app.id, 'error', `All replicas down for 3 checks; app marked degraded.`);
        }
      } else {
        allDownCounts.set(app.id, 0);
        if (app.status === 'degraded') {
          updateApp(app.id, { status: 'running' });
          addEvent(app.id, 'info', `Healthy replica recovered; app status restored to running.`);
        }
      }
    }
  } catch (err) {
    console.error('Monitor loop error:', err.message);
  }
}

export async function checkGitUpdatesOnce() {
  if (gitPollRunning) return [];
  gitPollRunning = true;
  const triggered = [];
  const activeStatuses = new Set(['queued', 'clone', 'detect', 'build', 'start', 'route', 'health', 'building']);
  try {
    for (const app of listAllApps()) {
      if (!app.autoDeploy || app.status === 'stopped') continue;
      const deps = listDeploymentsByApp(app.id);
      const latest = deps[0];
      if (latest && activeStatuses.has(latest.status)) continue;

      const out = await spawnJson('git', ['ls-remote', '--heads', app.repoUrl, app.branch || 'main']);
      const fullSha = (out.split(/\s+/)[0] || '').trim();
      if (!/^[0-9a-f]{7,40}$/i.test(fullSha)) continue;
      const remoteSha = fullSha.slice(0, 7);
      const knownSha = (latest?.commitSha || '').slice(0, 7);
      if (remoteSha === knownSha || inFlightGitShas.get(app.id) === remoteSha) continue;

      inFlightGitShas.set(app.id, remoteSha);
      let msg = `Auto-sync commit ${remoteSha} on ${app.branch || 'main'}`;
      try {
        const m = app.repoUrl.match(/github\.com\/([^/]+)\/([^/]+)/i);
        if (m) {
          const r = await fetch(`https://api.github.com/repos/${m[1]}/${m[2].replace(/\.git$/, '')}/commits/${fullSha}`);
          if (r.ok) {
            const j = await r.json();
            if (j?.commit?.message) msg = j.commit.message.split('\n')[0].slice(0, 120);
          }
        }
      } catch {}

      const deployment = insertDeployment({
        id: randomId('dep_'),
        appId: app.id,
        commitSha: remoteSha,
        commitMessage: msg,
        trigger: 'auto-git',
        status: 'queued',
        stages: createInitialStages('queued'),
      });
      addEvent(app.id, 'info', `Auto-detected new commit ${remoteSha} on ${app.branch || 'main'}; queuing build.`);
      enqueueDeployment({ appId: app.id, deploymentId: deployment.id });
      triggered.push({ appId: app.id, appName: app.name, commitSha: remoteSha, deploymentId: deployment.id });
    }
  } catch (err) {
    console.error('Git sync poll error:', err.message);
  } finally {
    gitPollRunning = false;
  }
  return triggered;
}

export function startMonitorLoop() {
  const interval = setInterval(pollOnce, 10000);
  const gitInterval = setInterval(checkGitUpdatesOnce, 30000);
  interval.unref();
  gitInterval.unref();
  return interval;
}
