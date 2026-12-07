import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import express from 'express';
import {
  addEvent,
  countAppsByUser,
  countRecentDeploysByUser,
  createInitialStages,
  createUser,
  deleteAppRow,
  getAppById,
  getAppBySlug,
  getAppEnvKeys,
  getAppRaw,
  getDeploymentById,
  getUserById,
  getUserByUsername,
  insertApp,
  insertDeployment,
  listAllApps,
  listAppsByUser,
  listContainersByApp,
  listDeploymentsByApp,
  listEventsByApp,
  setAppEnvVars,
  updateApp,
} from './db.js';
import {
  hashPassword,
  randomId,
  randomSecret,
  signJwt,
  verifyGitHubSignature,
  verifyJwt,
  verifyPassword,
} from './crypto.js';
import {
  deleteAppResources,
  deployEmitter,
  enqueueDeployment,
  getDeploymentLogs,
  killContainerByName,
  pauseContainerByName,
  restartAppContainers,
  startAppContainers,
  stopAppContainers,
  unpauseContainerByName,
} from './deployer.js';
import { detectStack } from './detect.js';
import { checkGitUpdatesOnce, startMonitorLoop } from './monitor.js';
import { reloadNginx, setNginxAlgorithm, testNginx, toggleNginxBackendPort } from './nginx.js';
import {
  getAnsibleState,
  getDockerImages,
  getNagiosStatus,
  getNginxStats,
  getSystemOverview,
  getTerraformState,
  pruneDockerImages,
  runNginxBurst,
  triggerNagiosRecheck,
} from './system.js';

const PORT = Number(process.env.PORT || 4000);
const INVITE_CODE = process.env.INVITE_CODE || 'CLOUDFORGE-INT333';
const TTL_HOURS = Number(process.env.TTL_HOURS || 0);
const GITHUB_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

const app = express();

// Raw body capture for GitHub webhook HMAC verification
app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

// Basic CORS for local testing and same-origin
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

// Global in-memory rate limiter (120 req/min per IP)
const rateBuckets = new Map();
app.use('/api', (req, res, next) => {
  if (req.path === '/health') return next();
  const ip = req.ip || 'unknown';
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start > 60000) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(ip, bucket);
  }
  bucket.count++;
  if (bucket.count > 120) {
    return errRes(res, 429, 'RATE_LIMITED', 'Too many requests. Please slow down.');
  }
  next();
});

function errRes(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

function authMiddleware(req, res, next) {
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const queryToken = typeof req.query.token === 'string' ? req.query.token : '';
  const token = bearer || queryToken;
  const payload = verifyJwt(token);
  if (!payload) return errRes(res, 401, 'UNAUTHORIZED', 'Invalid or missing authentication token.');
  const user = getUserById(payload.sub);
  if (!user) return errRes(res, 401, 'UNAUTHORIZED', 'User account no longer exists.');
  req.user = user;
  next();
}

function sanitizeSlug(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

function spawnGitCapture(args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve({ code: 1, stdout, stderr: 'Timed out' });
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: 1, stdout, stderr: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
  });
}

// Health
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Auth
app.post('/api/auth/register', (req, res) => {
  const { username, password, inviteCode } = req.body || {};
  if (!username || !password || !inviteCode) {
    return errRes(res, 400, 'BAD_REQUEST', 'Username, password, and inviteCode are required.');
  }
  if (String(inviteCode) !== INVITE_CODE) {
    return errRes(res, 403, 'INVALID_INVITE', 'Invite code is invalid.');
  }
  const cleanUser = String(username).trim().toLowerCase();
  if (!/^[a-z0-9_-]{3,24}$/.test(cleanUser)) {
    return errRes(res, 400, 'INVALID_USERNAME', 'Username must be 3-24 characters (a-z, 0-9, _, -).');
  }
  if (String(password).length < 6) {
    return errRes(res, 400, 'WEAK_PASSWORD', 'Password must be at least 6 characters.');
  }
  if (getUserByUsername(cleanUser)) {
    return errRes(res, 409, 'USER_EXISTS', 'Username is already registered.');
  }
  const user = createUser(randomId('usr_'), cleanUser, hashPassword(String(password)));
  const token = signJwt({ sub: user.id, username: user.username });
  res.status(201).json({ token, user });
});

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const cleanUser = String(username || '').trim().toLowerCase();
  const user = getUserByUsername(cleanUser);
  if (!user || !verifyPassword(String(password || ''), user.password_hash)) {
    return errRes(res, 401, 'INVALID_CREDENTIALS', 'Incorrect username or password.');
  }
  const token = signJwt({ sub: user.id, username: user.username });
  res.json({ token, user: { id: user.id, username: user.username, createdAt: user.created_at } });
});

app.get('/api/me', authMiddleware, (req, res) => {
  res.json(req.user);
});

// Repos
app.post('/api/repos/inspect', authMiddleware, async (req, res) => {
  const { url, branch } = req.body || {};
  const m = String(url || '').trim().match(GITHUB_URL_RE);
  if (!m) {
    return errRes(
      res,
      400,
      'INVALID_REPO_URL',
      'Only public https://github.com/OWNER/REPO URLs are supported.'
    );
  }
  const [, owner, repo] = m;
  const cleanUrl = `https://github.com/${owner}/${repo}`;

  // List remote branches cleanly
  const lsRes = await spawnGitCapture(['ls-remote', '--heads', '--symref', cleanUrl]);
  if (lsRes.code !== 0) {
    return errRes(
      res,
      400,
      'REPO_UNREACHABLE',
      'Could not reach repository. Make sure it exists and is public (private repos are not supported).'
    );
  }

  let defaultBranch = 'main';
  const branches = [];
  for (const line of lsRes.stdout.split(/\r?\n/)) {
    const sym = line.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD/);
    if (sym) defaultBranch = sym[1];
    const head = line.match(/refs\/heads\/([^\s]+)$/);
    if (head && !branches.includes(head[1])) branches.push(head[1]);
  }
  if (!branches.length) branches.push(defaultBranch);
  const targetBranch = branch && branches.includes(branch) ? branch : defaultBranch;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-inspect-'));
  try {
    const cloneRes = await spawnGitCapture([
      'clone',
      '--depth',
      '1',
      '--single-branch',
      '--branch',
      targetBranch,
      cleanUrl,
      tmpDir,
    ]);
    if (cloneRes.code !== 0) {
      return errRes(res, 400, 'CLONE_FAILED', `Could not clone branch "${targetBranch}".`);
    }
    const detected = detectStack(tmpDir);
    res.json({
      owner,
      repo,
      defaultBranch,
      branches,
      detected: {
        type: detected.type,
        port: detected.port,
        startCommand: detected.startCommand,
        dockerfilePreview: detected.dockerfilePreview,
      },
      warnings: detected.warnings,
    });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

// Apps
app.get('/api/apps', authMiddleware, (req, res) => {
  res.json(listAllApps().filter((a) => {
    const raw = getAppRaw(a.id);
    return raw && raw.user_id === req.user.id;
  }));
});

app.post('/api/apps', authMiddleware, (req, res) => {
  const {
    name,
    repoUrl,
    branch = 'main',
    rootDir = '/',
    port = 3000,
    env = {},
    replicas,
    memoryMb = 256,
    healthPath = '/',
    environment = 'dev',
    autoDeploy = true,
  } = req.body || {};

  if (countAppsByUser(req.user.id) >= 3) {
    return errRes(res, 403, 'APP_LIMIT_REACHED', 'Maximum 3 apps allowed per user.');
  }
  const oneHourAgo = new Date(Date.now() - 3600000).toISOString();
  if (countRecentDeploysByUser(req.user.id, oneHourAgo) >= 10) {
    return errRes(res, 429, 'DEPLOY_RATE_LIMIT', 'Maximum 10 deployments per hour reached.');
  }

  const m = String(repoUrl || '').trim().match(GITHUB_URL_RE);
  if (!m) {
    return errRes(res, 400, 'INVALID_REPO_URL', 'Only public https://github.com/OWNER/REPO URLs are supported.');
  }
  const [, owner, repo] = m;
  const envEntries = Object.entries(env || {});
  if (envEntries.length > 30) {
    return errRes(res, 400, 'TOO_MANY_ENV_VARS', 'Maximum 30 environment variables allowed.');
  }

  let slug = sanitizeSlug(name || repo);
  if (!slug) slug = sanitizeSlug(repo) || 'app';
  if (getAppBySlug(slug)) {
    slug = `${slug.slice(0, 24)}-${randomId('').slice(0, 4)}`;
  }

  const envType = environment === 'prod' ? 'prod' : 'dev';
  const repCount = Math.min(4, Math.max(1, Number(replicas) || (envType === 'prod' ? 2 : 1)));
  const memVal = Math.min(512, Math.max(128, Number(memoryMb) || 256));
  const portVal = Math.min(65535, Math.max(1, Number(port) || 3000));

  const appId = randomId('app_');
  const createdApp = insertApp({
    id: appId,
    userId: req.user.id,
    slug,
    name: String(name || repo).slice(0, 48),
    owner,
    repoUrl: `https://github.com/${owner}/${repo}`,
    branch: String(branch || 'main'),
    rootDir: String(rootDir || '/'),
    port: portVal,
    replicas: repCount,
    memoryMb: memVal,
    healthPath: String(healthPath || '/'),
    environment: envType,
    status: 'building',
    url: '',
    autoDeploy: Boolean(autoDeploy),
    webhookSecret: randomSecret(20),
  });

  if (envEntries.length) {
    setAppEnvVars(appId, env);
  }

  const deployment = insertDeployment({
    id: randomId('dep_'),
    appId,
    trigger: 'manual',
    status: 'queued',
    stages: createInitialStages('queued'),
  });

  addEvent(appId, 'info', `App ${createdApp.slug} created; initial deployment queued.`);
  enqueueDeployment({ appId, deploymentId: deployment.id });

  res.status(201).json({ app: createdApp, deployment });
});

function requireOwnedApp(req, res) {
  const raw = getAppRaw(req.params.id);
  if (!raw) {
    errRes(res, 404, 'APP_NOT_FOUND', 'Application not found.');
    return null;
  }
  if (raw.user_id !== req.user.id) {
    errRes(res, 403, 'FORBIDDEN', 'You do not own this application.');
    return null;
  }
  return getAppById(raw.id);
}

app.get('/api/apps/:id', authMiddleware, (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  res.json({ ...appObj, envKeys: getAppEnvKeys(appObj.id) });
});

app.patch('/api/apps/:id', authMiddleware, (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  const { replicas, memoryMb, healthPath, autoDeploy, port } = req.body || {};
  const patch = {};
  if (replicas !== undefined) patch.replicas = Math.min(4, Math.max(1, Number(replicas) || 1));
  if (memoryMb !== undefined) patch.memoryMb = Math.min(512, Math.max(128, Number(memoryMb) || 256));
  if (healthPath !== undefined) patch.healthPath = String(healthPath || '/');
  if (port !== undefined) patch.port = Math.min(65535, Math.max(1, Number(port) || 3000));
  if (autoDeploy !== undefined) patch.autoDeploy = Boolean(autoDeploy);
  const updated = updateApp(appObj.id, patch);
  res.json(updated);
});

app.delete('/api/apps/:id', authMiddleware, async (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  await deleteAppResources(appObj);
  deleteAppRow(appObj.id);
  res.json({ ok: true });
});

app.post('/api/apps/:id/deploy', authMiddleware, (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  const oneHourAgo = new Date(Date.now() - 3600000).toISOString();
  if (countRecentDeploysByUser(req.user.id, oneHourAgo) >= 10) {
    return errRes(res, 429, 'DEPLOY_RATE_LIMIT', 'Maximum 10 deployments per hour reached.');
  }
  const deployment = insertDeployment({
    id: randomId('dep_'),
    appId: appObj.id,
    trigger: 'manual',
    status: 'queued',
    stages: createInitialStages('queued'),
  });
  enqueueDeployment({ appId: appObj.id, deploymentId: deployment.id });
  res.status(202).json(deployment);
});

app.post('/api/apps/:id/rollback', authMiddleware, (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  const { deploymentId } = req.body || {};
  const target = getDeploymentById(deploymentId);
  if (!target || target.appId !== appObj.id || !target.imageTag) {
    return errRes(res, 400, 'INVALID_ROLLBACK_TARGET', 'Target deployment has no retained image.');
  }
  const deployment = insertDeployment({
    id: randomId('dep_'),
    appId: appObj.id,
    commitSha: target.commitSha,
    commitMessage: `Rollback to ${target.commitSha || target.id}`,
    trigger: 'rollback',
    status: 'queued',
    imageTag: target.imageTag,
    stages: createInitialStages('queued'),
  });
  enqueueDeployment({
    appId: appObj.id,
    deploymentId: deployment.id,
    rollbackImageTag: target.imageTag,
  });
  res.status(202).json(deployment);
});

app.post('/api/apps/:id/stop', authMiddleware, async (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  res.json(await stopAppContainers(appObj));
});

app.post('/api/apps/:id/start', authMiddleware, async (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  res.json(await startAppContainers(appObj));
});

app.post('/api/apps/:id/restart', authMiddleware, async (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  res.json(await restartAppContainers(appObj));
});

app.put('/api/apps/:id/env', authMiddleware, (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  const entries = Object.entries(req.body || {});
  if (entries.length > 30) {
    return errRes(res, 400, 'TOO_MANY_ENV_VARS', 'Maximum 30 environment variables allowed.');
  }
  setAppEnvVars(appObj.id, req.body || {});
  addEvent(appObj.id, 'info', `Updated ${entries.length} environment variable(s). Redeploy to apply.`);
  res.json({ ok: true });
});

app.get('/api/apps/:id/deployments', authMiddleware, (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  res.json(listDeploymentsByApp(appObj.id));
});

app.get('/api/apps/:id/containers', authMiddleware, (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  res.json(listContainersByApp(appObj.id));
});

app.post('/api/apps/:id/containers/:name/kill', authMiddleware, async (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  const containers = listContainersByApp(appObj.id);
  const found = containers.find((c) => c.name === req.params.name);
  if (!found) {
    return errRes(res, 404, 'CONTAINER_NOT_FOUND', 'Container does not belong to this app.');
  }
  await killContainerByName(appObj, found.name);
  res.json({ ok: true });
});

app.post('/api/apps/:id/containers/:name/pause', authMiddleware, async (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  const containers = listContainersByApp(appObj.id);
  const found = containers.find((c) => c.name === req.params.name);
  if (!found) return errRes(res, 404, 'CONTAINER_NOT_FOUND', 'Container not found.');
  await pauseContainerByName(appObj, found.name);
  res.json({ ok: true });
});

app.post('/api/apps/:id/containers/:name/unpause', authMiddleware, async (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  const containers = listContainersByApp(appObj.id);
  const found = containers.find((c) => c.name === req.params.name);
  if (!found) return errRes(res, 404, 'CONTAINER_NOT_FOUND', 'Container not found.');
  await unpauseContainerByName(appObj, found.name);
  res.json({ ok: true });
});

app.get('/api/apps/:id/events', authMiddleware, (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  res.json(listEventsByApp(appObj.id));
});

app.get('/api/deployments', authMiddleware, (req, res) => {
  const userApps = listAppsByUser(req.user.id);
  const all = [];
  for (const a of userApps) {
    for (const d of listDeploymentsByApp(a.id)) {
      const durationMs = d.finishedAt
        ? Math.max(0, new Date(d.finishedAt).getTime() - new Date(d.createdAt).getTime())
        : (Date.now() - new Date(d.createdAt).getTime());
      all.push({
        ...d,
        appName: a.name,
        appSlug: a.slug,
        appUrl: a.url || `http://${a.slug}.${process.env.PUBLIC_IP || '127.0.0.1'}.sslip.io`,
        environment: a.environment,
        branch: a.branch,
        repoUrl: a.repoUrl,
        autoDeploy: a.autoDeploy,
        durationMs,
      });
    }
  }
  all.sort((x, y) => new Date(y.createdAt).getTime() - new Date(x.createdAt).getTime());
  res.json(all.slice(0, 40));
});

app.post('/api/deployments/sync', authMiddleware, async (_req, res) => {
  const triggered = await checkGitUpdatesOnce();
  res.json({ ok: true, triggered });
});

// SSE Streams
app.get('/api/deployments/:id/logs/stream', authMiddleware, (req, res) => {
  const dep = getDeploymentById(req.params.id);
  if (!dep) return errRes(res, 404, 'DEPLOYMENT_NOT_FOUND', 'Deployment not found.');
  const raw = getAppRaw(dep.appId);
  if (!raw || raw.user_id !== req.user.id) {
    return errRes(res, 403, 'FORBIDDEN', 'You do not own this deployment.');
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const existingLogs = getDeploymentLogs(dep.id);
  for (const line of existingLogs.split(/\r?\n/)) {
    if (!line.trim()) continue;
    res.write(`event: log\ndata: ${JSON.stringify({ ts: dep.createdAt, stage: 'history', line })}\n\n`);
  }

  if (dep.status === 'live' || dep.status === 'failed' || dep.status === 'superseded') {
    const appObj = getAppById(dep.appId);
    res.write(`event: done\ndata: ${JSON.stringify({ status: dep.status, url: appObj?.url || '' })}\n\n`);
    return res.end();
  }

  const listener = (evt) => {
    res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt.data)}\n\n`);
    if (evt.type === 'done') res.end();
  };
  deployEmitter.on(`deploy:${dep.id}`, listener);
  const keepalive = setInterval(() => res.write(': keepalive\n\n'), 15000);

  req.on('close', () => {
    clearInterval(keepalive);
    deployEmitter.off(`deploy:${dep.id}`, listener);
  });
});

app.get('/api/apps/:id/runtime-logs/stream', authMiddleware, (req, res) => {
  const appObj = requireOwnedApp(req, res);
  if (!appObj) return;
  const containers = listContainersByApp(appObj.id);
  const target = req.query.container
    ? containers.find((c) => c.name === req.query.container)
    : containers[0];

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  if (!target) {
    res.write(`event: log\ndata: ${JSON.stringify({ ts: new Date().toISOString(), container: 'none', line: 'No active containers for this app.' })}\n\n`);
    return res.end();
  }

  const child = spawn('docker', ['logs', '-f', '--tail', '50', target.name], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const sendLines = (buf) => {
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      res.write(`event: log\ndata: ${JSON.stringify({ ts: new Date().toISOString(), container: target.name, line })}\n\n`);
    }
  };
  child.stdout.on('data', sendLines);
  child.stderr.on('data', sendLines);
  req.on('close', () => {
    try { child.kill('SIGTERM'); } catch {}
  });
});

// GitHub Webhook
app.post('/api/webhooks/github/:appId', (req, res) => {
  const raw = getAppRaw(req.params.appId);
  if (!raw) return errRes(res, 404, 'APP_NOT_FOUND', 'App not found.');
  const sig = req.headers['x-hub-signature-256'];
  if (!verifyGitHubSignature(req.rawBody, sig, raw.webhook_secret)) {
    return errRes(res, 401, 'INVALID_SIGNATURE', 'Invalid X-Hub-Signature-256 header.');
  }
  if (!raw.auto_deploy) {
    return res.json({ ok: true, ignored: 'autoDeploy disabled' });
  }
  const ref = req.body?.ref || '';
  if (ref !== `refs/heads/${raw.branch}`) {
    return res.json({ ok: true, ignored: `Push ref ${ref} does not match ${raw.branch}` });
  }
  const deployment = insertDeployment({
    id: randomId('dep_'),
    appId: raw.id,
    commitSha: (req.body?.after || '').slice(0, 7),
    commitMessage: req.body?.head_commit?.message || 'GitHub webhook push',
    trigger: 'webhook',
    status: 'queued',
    stages: createInitialStages('queued'),
  });
  enqueueDeployment({ appId: raw.id, deploymentId: deployment.id });
  res.status(202).json({ ok: true, deploymentId: deployment.id });
});

// System
app.get('/api/system/overview', authMiddleware, async (_req, res) => {
  res.json(await getSystemOverview());
});

app.get('/api/system/nginx', authMiddleware, (_req, res) => {
  res.json(getNginxStats());
});

app.get('/api/system/terraform', authMiddleware, (_req, res) => {
  res.json(getTerraformState());
});

app.get('/api/system/ansible', authMiddleware, (_req, res) => {
  res.json(getAnsibleState());
});

app.post('/api/system/nginx/test', authMiddleware, async (_req, res) => {
  res.json(await testNginx());
});

app.post('/api/system/nginx/reload', authMiddleware, async (_req, res) => {
  res.json(await reloadNginx());
});

app.post('/api/system/nginx/backend', authMiddleware, async (req, res) => {
  try {
    const { port, state } = req.body || {};
    res.json(await toggleNginxBackendPort(port, state === 'down' ? 'down' : 'up'));
  } catch (e) {
    errRes(res, 400, 'NGINX_BACKEND_ERROR', e.message);
  }
});

app.post('/api/system/nginx/algorithm', authMiddleware, async (req, res) => {
  try {
    const { algorithm } = req.body || {};
    res.json(await setNginxAlgorithm(algorithm));
  } catch (e) {
    errRes(res, 400, 'NGINX_ALGO_ERROR', e.message);
  }
});

app.post('/api/system/nginx/burst', authMiddleware, async (req, res) => {
  const { count, host } = req.body || {};
  res.json(await runNginxBurst(count, host));
});

app.get('/api/system/docker', authMiddleware, async (_req, res) => {
  res.json({ images: await getDockerImages() });
});

app.post('/api/system/docker/prune', authMiddleware, async (_req, res) => {
  res.json(await pruneDockerImages());
});

app.get('/api/system/nagios', authMiddleware, (_req, res) => {
  res.json(getNagiosStatus());
});

app.post('/api/system/nagios/recheck', authMiddleware, (_req, res) => {
  res.json(triggerNagiosRecheck());
});

app.post('/api/system/ec2/stop', authMiddleware, (_req, res) => {
  res.json({ ok: true, message: 'EC2 host is shutting down (pausing compute billing).' });
  setTimeout(() => {
    spawn('sudo', ['/usr/sbin/poweroff'], { detached: true, stdio: 'ignore' }).unref();
  }, 800);
});

// Optional TTL auto-cleanup loop
if (TTL_HOURS > 0) {
  setInterval(async () => {
    const cutoff = Date.now() - TTL_HOURS * 3600000;
    for (const appObj of listAllApps()) {
      if (new Date(appObj.createdAt).getTime() < cutoff) {
        await deleteAppResources(appObj);
        deleteAppRow(appObj.id);
      }
    }
  }, 3600000).unref();
}

// Start server + monitor loop when run directly
app.listen(PORT, '127.0.0.1', () => {
  console.log(`CloudForge Deploy Engine listening on http://127.0.0.1:${PORT}`);
  startMonitorLoop();
});
