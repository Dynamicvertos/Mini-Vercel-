import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  addEvent,
  createInitialStages,
  getAppById,
  getAppEnvVars,
  getDeploymentById,
  getDeploymentRaw,
  getUsedHostPorts,
  listContainersByApp,
  markPreviousDeploymentsSuperseded,
  removeContainerRow,
  updateApp,
  updateDeployment,
  upsertContainer,
} from './db.js';
import { maskSecrets, randomId } from './crypto.js';
import { detectStack } from './detect.js';
import {
  reloadNginx,
  removeAppNginxConfig,
  restoreOrDeleteAppNginxConfig,
  testNginx,
  writeAppNginxConfig,
  writeStoppedAppNginxConfig,
} from './nginx.js';

const BUILDS_DIR = process.env.BUILDS_DIR || '/var/cloudforge/builds';
const PUBLIC_IP = process.env.PUBLIC_IP || '127.0.0.1';
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_REPO_BYTES = 300 * 1024 * 1024;

export const deployEmitter = new EventEmitter();
deployEmitter.setMaxListeners(200);

const queue = [];
let activeRunning = false;

function getDirSizeBytes(dirPath) {
  let total = 0;
  const stack = [dirPath];
  while (stack.length) {
    const cur = stack.pop();
    const entries = fs.readdirSync(cur, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === '.git') continue;
        stack.push(full);
      } else if (ent.isFile()) {
        total += fs.statSync(full).size;
      }
      if (total > MAX_REPO_BYTES) return total;
    }
  }
  return total;
}

function spawnStream(cmd, args, { cwd, env, timeoutMs = 120000, onLine } = {}) {
  return new Promise((resolve) => {
    const safeHome = process.env.HOME && process.env.HOME !== '/home/cloudforge' ? process.env.HOME : '/var/cloudforge';
    const dockerCfg = process.env.DOCKER_CONFIG || '/var/cloudforge/.docker';
    try { fs.mkdirSync(dockerCfg, { recursive: true }); } catch {}
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, HOME: safeHome, DOCKER_CONFIG: dockerCfg, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);

    const handleChunk = (buf, isErr) => {
      const text = buf.toString('utf8');
      if (isErr) stderr += text;
      else stdout += text;
      if (onLine) {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) onLine(line);
        }
      }
    };

    child.stdout.on('data', (d) => handleChunk(d, false));
    child.stderr.on('data', (d) => handleChunk(d, true));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: err.message, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

function allocatePorts(count) {
  const used = getUsedHostPorts();
  const allocated = [];
  for (let p = 20000; p <= 29999 && allocated.length < count; p++) {
    if (!used.has(p)) {
      used.add(p);
      allocated.push(p);
    }
  }
  if (allocated.length < count) {
    throw new Error('No free host ports available in range 20000-29999');
  }
  return allocated;
}

function httpHealthCheck(port, healthPath) {
  return new Promise((resolve) => {
    const pathNorm = healthPath.startsWith('/') ? healthPath : `/${healthPath}`;
    const req = http.get(
      { host: '127.0.0.1', port, path: pathNorm, timeout: 2500 },
      (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 500);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForReplicasHealthy(ports, healthPath, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const results = await Promise.all(ports.map((p) => httpHealthCheck(p, healthPath)));
    if (results.every(Boolean)) return true;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

async function pruneOldImages(slug, keepCount = 3) {
  const list = await spawnStream('docker', [
    'images',
    `cf-${slug}`,
    '--format',
    '{{.Repository}}:{{.Tag}}',
  ]);
  if (list.code !== 0) return;
  const tags = list.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.endsWith(':<none>'));
  for (const oldTag of tags.slice(keepCount)) {
    await spawnStream('docker', ['rmi', oldTag]);
  }
}

async function removeContainers(names) {
  for (const name of names) {
    await spawnStream('docker', ['rm', '-f', name]);
    removeContainerRow(name);
  }
}

export function enqueueDeployment(job) {
  queue.push(job);
  const pos = queue.length + (activeRunning ? 1 : 0);
  deployEmitter.emit(`deploy:${job.deploymentId}`, {
    type: 'log',
    data: { ts: new Date().toISOString(), stage: 'queued', line: `Queued at position #${pos}` },
  });
  processQueue();
  return pos;
}

async function processQueue() {
  if (activeRunning || queue.length === 0) return;
  activeRunning = true;
  const job = queue.shift();
  try {
    await executeDeployJob(job);
  } catch (err) {
    console.error('Unhandled deploy error:', err);
  } finally {
    activeRunning = false;
    processQueue();
  }
}

async function executeDeployJob({ appId, deploymentId, rollbackImageTag = null }) {
  const app = getAppById(appId);
  if (!app) return;
  const envMap = getAppEnvVars(appId);
  let dep = getDeploymentById(deploymentId);
  let stages = dep.stages || createInitialStages('queued');
  let logsBuffer = getDeploymentRaw(deploymentId)?.logs_text || '';

  const emitLog = (stage, rawLine) => {
    const safeLine = maskSecrets(rawLine, envMap);
    const ts = new Date().toISOString();
    const formatted = `[${ts}] [${stage}] ${safeLine}\n`;
    if (Buffer.byteLength(logsBuffer, 'utf8') < MAX_LOG_BYTES) {
      logsBuffer += formatted;
    }
    deployEmitter.emit(`deploy:${deploymentId}`, {
      type: 'log',
      data: { ts, stage, line: safeLine },
    });
  };

  const setStage = (stageName, status) => {
    const now = new Date().toISOString();
    stages = stages.map((s) => {
      if (s.name !== stageName) return s;
      const startedAt = s.startedAt || now;
      const durationMs =
        status === 'done' || status === 'failed'
          ? Math.max(10, Date.now() - new Date(startedAt).getTime())
          : s.durationMs;
      return { ...s, status, startedAt, durationMs };
    });
    updateDeployment(deploymentId, { stages, logsText: logsBuffer });
    deployEmitter.emit(`deploy:${deploymentId}`, {
      type: 'stage',
      data: { stage: stageName, status },
    });
  };

  const buildRoot = path.join(BUILDS_DIR, app.id, deploymentId);
  const newContainerNames = [];
  let prevNginxConf = null;
  let wroteNginx = false;

  const failDeployment = async (stageName, reason) => {
    setStage(stageName, 'failed');
    emitLog(stageName, `ERROR: ${reason}`);
    if (newContainerNames.length) {
      await removeContainers(newContainerNames);
    }
    if (wroteNginx) {
      restoreOrDeleteAppNginxConfig(app.slug, prevNginxConf);
      await reloadNginx();
    }
    updateDeployment(deploymentId, {
      status: 'failed',
      failureReason: reason,
      logsText: logsBuffer,
      finishedAt: new Date().toISOString(),
    });
    // Keep old version running if there is a previous live deployment
    const hasPreviousLive = Boolean(app.currentDeploymentId);
    updateApp(app.id, { status: hasPreviousLive ? 'running' : 'failed' });
    addEvent(app.id, 'error', `Deployment ${deploymentId} failed at ${stageName}: ${reason}`);
    deployEmitter.emit(`deploy:${deploymentId}`, {
      type: 'done',
      data: { status: 'failed', url: app.url || '' },
    });
  };

  try {
    updateApp(app.id, { status: 'building' });
    updateDeployment(deploymentId, { status: 'building' });
    setStage('queued', 'done');

    let imageTag = rollbackImageTag;
    let shortSha = dep.commitSha || 'rollback';

    if (!rollbackImageTag) {
      // Stage: clone
      setStage('clone', 'running');
      fs.mkdirSync(buildRoot, { recursive: true });
      emitLog('clone', `Cloning ${app.repoUrl} (branch: ${app.branch})...`);
      const cloneRes = await spawnStream(
        'git',
        ['clone', '--depth', '1', '--single-branch', '--branch', app.branch, app.repoUrl, buildRoot],
        {
          env: { GIT_TERMINAL_PROMPT: '0' },
          timeoutMs: 120000,
          onLine: (line) => emitLog('clone', line),
        }
      );
      if (cloneRes.code !== 0) {
        const reason = cloneRes.timedOut
          ? 'Git clone timed out after 120s.'
          : 'Git clone failed (check that the repository is public and the branch exists).';
        return await failDeployment('clone', reason);
      }

      const sizeBytes = getDirSizeBytes(buildRoot);
      if (sizeBytes > MAX_REPO_BYTES) {
        return await failDeployment('clone', 'Repository exceeds 300 MB size limit.');
      }

      const shaRes = await spawnStream('git', ['rev-parse', '--short', 'HEAD'], { cwd: buildRoot });
      const msgRes = await spawnStream('git', ['log', '-1', '--pretty=%s'], { cwd: buildRoot });
      shortSha = shaRes.stdout.trim() || randomId('').slice(0, 7);
      const commitMsg = msgRes.stdout.trim() || 'Deploy commit';
      updateDeployment(deploymentId, { commitSha: shortSha, commitMessage: commitMsg });
      emitLog('clone', `Checked out ${shortSha}: ${commitMsg}`);
      setStage('clone', 'done');

      // Stage: detect
      setStage('detect', 'running');
      const subDir = app.rootDir && app.rootDir !== '/' ? path.join(buildRoot, app.rootDir.replace(/^\/+/, '')) : buildRoot;
      if (!fs.existsSync(subDir)) {
        return await failDeployment('detect', `Root directory "${app.rootDir}" does not exist in repository.`);
      }
      const detected = detectStack(subDir);
      if (detected.type === 'unknown') {
        return await failDeployment('detect', detected.warnings[0] || 'Unsupported repository layout.');
      }
      emitLog('detect', `Detected stack: ${detected.type} (port ${app.port || detected.port})`);
      if (!detected.hasDockerfile) {
        fs.writeFileSync(path.join(subDir, 'Dockerfile'), detected.dockerfilePreview, 'utf8');
        emitLog('detect', 'Generated Dockerfile automatically for container build.');
      }
      setStage('detect', 'done');

      // Stage: build
      setStage('build', 'running');
      imageTag = `cf-${app.slug}:${shortSha}-${deploymentId.slice(-4)}`;
      updateDeployment(deploymentId, { imageTag });
      emitLog('build', `Building Docker image ${imageTag}...`);
      const buildRes = await spawnStream('docker', ['build', '-t', imageTag, '.'], {
        cwd: subDir,
        timeoutMs: 600000,
        onLine: (line) => emitLog('build', line),
      });
      if (buildRes.code !== 0) {
        return await failDeployment(
          'build',
          buildRes.timedOut ? 'Docker build timed out after 10 minutes.' : `Docker build failed (exit ${buildRes.code}).`
        );
      }
      await pruneOldImages(app.slug, 3);
      setStage('build', 'done');
    } else {
      setStage('clone', 'done');
      setStage('detect', 'done');
      setStage('build', 'done');
      emitLog('build', `Using retained image ${imageTag} for rollback.`);
    }

    // Stage: start (blue/green)
    setStage('start', 'running');
    const desiredReplicas = app.replicas || (app.environment === 'prod' ? 2 : 1);
    const ports = allocatePorts(desiredReplicas);
    const oldContainers = listContainersByApp(app.id);

    for (let i = 0; i < desiredReplicas; i++) {
      const hostPort = ports[i];
      const cName = `cf-${app.slug}-${deploymentId.slice(-4)}-${i + 1}`;
      const args = [
        'run',
        '-d',
        '--name', cName,
        '--restart', 'unless-stopped',
        '--memory', `${app.memoryMb || 256}m`,
        '--cpus', '0.5',
        '--pids-limit', '200',
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges',
        '--label', `cloudforge.app=${app.slug}`,
        '--label', `cloudforge.deploy=${deploymentId}`,
        '-p', `127.0.0.1:${hostPort}:${app.port || 3000}`,
        '-e', `PORT=${app.port || 3000}`,
      ];
      for (const [k, v] of Object.entries(envMap)) {
        args.push('-e', `${k}=${v}`);
      }
      args.push(imageTag);

      emitLog('start', `Starting replica ${cName} on 127.0.0.1:${hostPort}...`);
      const runRes = await spawnStream('docker', args);
      if (runRes.code !== 0) {
        return await failDeployment('start', `Failed to start container ${cName}: ${runRes.stderr}`);
      }
      newContainerNames.push(cName);
      upsertContainer({
        name: cName,
        appId: app.id,
        image: imageTag,
        status: 'running',
        health: 'starting',
        hostPort,
        cpuPct: 0.4,
        memMb: 32,
        restarts: 0,
        startedAt: new Date().toISOString(),
      });
    }
    setStage('start', 'done');

    // Stage: route
    setStage('route', 'running');
    emitLog('route', `Generating Nginx upstream for ${app.slug}.${PUBLIC_IP}.sslip.io...`);
    const written = writeAppNginxConfig(app.slug, ports);
    prevNginxConf = written.previousContent;
    wroteNginx = true;
    const testRes = await testNginx();
    if (!testRes.ok) {
      return await failDeployment('route', `Nginx config test failed: ${testRes.output}`);
    }
    setStage('route', 'done');

    // Stage: health
    setStage('health', 'running');
    emitLog('health', `Polling ${app.healthPath || '/'} on ${ports.length} replica(s) for up to 30s...`);
    const healthy = await waitForReplicasHealthy(ports, app.healthPath || '/', 30000);
    if (!healthy) {
      let tail = '';
      if (newContainerNames[0]) {
        const logRes = await spawnStream('docker', ['logs', '--tail', '30', newContainerNames[0]]);
        tail = (logRes.stdout + '\n' + logRes.stderr).trim();
        if (tail) emitLog('health', `Container tail:\n${tail}`);
      }
      return await failDeployment(
        'health',
        `Health check failed on ${app.healthPath || '/'} after 30s. Previous version kept live.`
      );
    }
    for (let i = 0; i < newContainerNames.length; i++) {
      upsertContainer({
        name: newContainerNames[i],
        appId: app.id,
        image: imageTag,
        status: 'running',
        health: 'healthy',
        hostPort: ports[i],
        cpuPct: 1.2,
        memMb: 48,
        restarts: 0,
        startedAt: new Date().toISOString(),
      });
    }
    setStage('health', 'done');

    // Stage: live
    setStage('live', 'running');
    const rel = await reloadNginx();
    if (!rel.ok) {
      return await failDeployment('live', `Nginx reload failed: ${rel.output}`);
    }
    if (oldContainers.length) {
      emitLog('live', `Stopping ${oldContainers.length} old container(s)...`);
      await removeContainers(oldContainers.map((c) => c.name));
    }
    const liveUrl = `http://${app.slug}.${PUBLIC_IP}.sslip.io`;
    markPreviousDeploymentsSuperseded(app.id, deploymentId);
    updateDeployment(deploymentId, {
      status: 'live',
      logsText: logsBuffer,
      finishedAt: new Date().toISOString(),
    });
    updateApp(app.id, {
      status: 'running',
      url: liveUrl,
      currentDeploymentId: deploymentId,
    });
    setStage('live', 'done');
    emitLog('live', `Deployment is LIVE at ${liveUrl}`);
    addEvent(app.id, 'info', `Deployment ${deploymentId} (${shortSha}) is live at ${liveUrl}`);
    deployEmitter.emit(`deploy:${deploymentId}`, {
      type: 'done',
      data: { status: 'live', url: liveUrl },
    });
  } finally {
    try {
      if (fs.existsSync(buildRoot)) fs.rmSync(buildRoot, { recursive: true, force: true });
    } catch {}
  }
}

export async function stopAppContainers(app) {
  const containers = listContainersByApp(app.id);
  for (const c of containers) {
    await spawnStream('docker', ['stop', c.name]);
    upsertContainer({ ...c, appId: app.id, status: 'exited', health: 'unhealthy' });
  }
  writeStoppedAppNginxConfig(app.slug);
  await reloadNginx();
  addEvent(app.id, 'info', 'Application stopped by user.');
  return updateApp(app.id, { status: 'stopped' });
}

export async function startAppContainers(app) {
  const containers = listContainersByApp(app.id);
  const ports = [];
  for (const c of containers) {
    await spawnStream('docker', ['start', c.name]);
    ports.push(c.hostPort);
    upsertContainer({ ...c, appId: app.id, status: 'running', health: 'healthy' });
  }
  if (ports.length) {
    writeAppNginxConfig(app.slug, ports);
    await testNginx();
    await reloadNginx();
  }
  addEvent(app.id, 'info', 'Application started by user.');
  return updateApp(app.id, { status: 'running' });
}

export async function restartAppContainers(app) {
  const containers = listContainersByApp(app.id);
  for (const c of containers) {
    await spawnStream('docker', ['restart', c.name]);
  }
  addEvent(app.id, 'info', 'Application containers restarted.');
  return updateApp(app.id, { status: 'running' });
}

export async function deleteAppResources(app) {
  const containers = listContainersByApp(app.id);
  await removeContainers(containers.map((c) => c.name));
  removeAppNginxConfig(app.slug);
  await reloadNginx();
}

export async function killContainerByName(app, containerName) {
  const res = await spawnStream('docker', ['kill', containerName]);
  addEvent(app.id, 'warn', `Container ${containerName} killed (chaos test); Docker restart policy will recover it.`);
  return res.code === 0;
}

export async function pauseContainerByName(app, containerName) {
  const res = await spawnStream('docker', ['pause', containerName]);
  addEvent(app.id, 'warn', `Container ${containerName} paused by user.`);
  return res.code === 0;
}

export async function unpauseContainerByName(app, containerName) {
  const res = await spawnStream('docker', ['unpause', containerName]);
  addEvent(app.id, 'info', `Container ${containerName} unpaused by user.`);
  return res.code === 0;
}

export function getDeploymentLogs(deploymentId) {
  const raw = getDeploymentRaw(deploymentId);
  return raw ? raw.logs_text || '' : '';
}
