import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { decryptValue, encryptValue } from './crypto.js';

const DB_PATH = process.env.DB_PATH || path.resolve(process.cwd(), 'data', 'cloudforge.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS apps (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    owner TEXT NOT NULL,
    repo_url TEXT NOT NULL,
    branch TEXT NOT NULL,
    root_dir TEXT NOT NULL DEFAULT '/',
    port INTEGER NOT NULL DEFAULT 3000,
    replicas INTEGER NOT NULL DEFAULT 1,
    memory_mb INTEGER NOT NULL DEFAULT 256,
    health_path TEXT NOT NULL DEFAULT '/',
    environment TEXT NOT NULL DEFAULT 'dev',
    status TEXT NOT NULL DEFAULT 'building',
    url TEXT NOT NULL DEFAULT '',
    current_deployment_id TEXT DEFAULT '',
    auto_deploy INTEGER NOT NULL DEFAULT 1,
    webhook_secret TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS deployments (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    commit_sha TEXT NOT NULL DEFAULT '',
    commit_message TEXT NOT NULL DEFAULT '',
    trigger TEXT NOT NULL DEFAULT 'manual',
    status TEXT NOT NULL DEFAULT 'queued',
    image_tag TEXT NOT NULL DEFAULT '',
    stages_json TEXT NOT NULL DEFAULT '[]',
    logs_text TEXT NOT NULL DEFAULT '',
    failure_reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    finished_at TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS env_vars (
    app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    encrypted_value TEXT NOT NULL,
    PRIMARY KEY (app_id, key)
  );

  CREATE TABLE IF NOT EXISTS containers (
    name TEXT PRIMARY KEY,
    app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    image TEXT NOT NULL,
    status TEXT NOT NULL,
    health TEXT NOT NULL DEFAULT 'starting',
    host_port INTEGER NOT NULL,
    cpu_pct REAL NOT NULL DEFAULT 0,
    mem_mb REAL NOT NULL DEFAULT 0,
    restarts INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    ts TEXT NOT NULL,
    level TEXT NOT NULL,
    message TEXT NOT NULL
  );
`);

export const STAGE_NAMES = ['queued', 'clone', 'detect', 'build', 'start', 'route', 'health', 'live'];

export function createInitialStages(activeStage = 'queued') {
  return STAGE_NAMES.map((name) => ({
    name,
    status: name === activeStage ? 'running' : 'pending',
    startedAt: name === activeStage ? new Date().toISOString() : null,
    durationMs: 0,
  }));
}

export function formatApp(row) {
  if (!row) return null;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    owner: row.owner,
    repoUrl: row.repo_url,
    branch: row.branch,
    rootDir: row.root_dir,
    port: row.port,
    replicas: row.replicas,
    memoryMb: row.memory_mb,
    healthPath: row.health_path,
    environment: row.environment,
    status: row.status,
    url: row.url,
    currentDeploymentId: row.current_deployment_id || null,
    autoDeploy: Boolean(row.auto_deploy),
    webhookSecret: row.webhook_secret,
    createdAt: row.created_at,
  };
}

export function formatDeployment(row) {
  if (!row) return null;
  let stages = [];
  try {
    stages = JSON.parse(row.stages_json || '[]');
  } catch {
    stages = [];
  }
  return {
    id: row.id,
    appId: row.app_id,
    commitSha: row.commit_sha,
    commitMessage: row.commit_message,
    trigger: row.trigger,
    status: row.status,
    imageTag: row.image_tag,
    stages,
    failureReason: row.failure_reason || null,
    createdAt: row.created_at,
    finishedAt: row.finished_at || null,
  };
}

export function formatContainer(row) {
  return {
    name: row.name,
    image: row.image,
    status: row.status,
    health: row.health,
    hostPort: row.host_port,
    cpuPct: Number(row.cpu_pct || 0),
    memMb: Number(row.mem_mb || 0),
    restarts: Number(row.restarts || 0),
    startedAt: row.started_at,
  };
}

export function getUserByUsername(username) {
  return db.prepare('SELECT id, username, password_hash, created_at FROM users WHERE username = ?').get(username);
}

export function getUserById(id) {
  return db.prepare('SELECT id, username, created_at FROM users WHERE id = ?').get(id);
}

export function createUser(id, username, passwordHash) {
  const now = new Date().toISOString();
  db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)').run(
    id,
    username,
    passwordHash,
    now
  );
  return { id, username, createdAt: now };
}

export function listAppsByUser(userId) {
  return db.prepare('SELECT * FROM apps WHERE user_id = ? ORDER BY created_at DESC').all(userId).map(formatApp);
}

export function listAllApps() {
  return db.prepare('SELECT * FROM apps ORDER BY created_at DESC').all().map(formatApp);
}

export function countAppsByUser(userId) {
  return db.prepare('SELECT COUNT(*) AS cnt FROM apps WHERE user_id = ?').get(userId).cnt;
}

export function getAppById(id) {
  return formatApp(db.prepare('SELECT * FROM apps WHERE id = ?').get(id));
}

export function getAppRaw(id) {
  return db.prepare('SELECT * FROM apps WHERE id = ?').get(id);
}

export function getAppBySlug(slug) {
  return formatApp(db.prepare('SELECT * FROM apps WHERE slug = ?').get(slug));
}

export function insertApp(app) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO apps (
      id, user_id, slug, name, owner, repo_url, branch, root_dir, port,
      replicas, memory_mb, health_path, environment, status, url,
      current_deployment_id, auto_deploy, webhook_secret, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    app.id,
    app.userId,
    app.slug,
    app.name,
    app.owner,
    app.repoUrl,
    app.branch,
    app.rootDir,
    app.port,
    app.replicas,
    app.memoryMb,
    app.healthPath,
    app.environment,
    app.status,
    app.url || '',
    app.currentDeploymentId || '',
    app.autoDeploy ? 1 : 0,
    app.webhookSecret,
    now,
    now
  );
  return getAppById(app.id);
}

export function updateApp(id, patch) {
  const fields = [];
  const values = [];
  const map = {
    replicas: 'replicas',
    memoryMb: 'memory_mb',
    healthPath: 'health_path',
    port: 'port',
    environment: 'environment',
    status: 'status',
    url: 'url',
    currentDeploymentId: 'current_deployment_id',
    autoDeploy: 'auto_deploy',
  };
  for (const [k, col] of Object.entries(map)) {
    if (patch[k] !== undefined) {
      fields.push(`${col} = ?`);
      values.push(k === 'autoDeploy' ? (patch[k] ? 1 : 0) : patch[k]);
    }
  }
  fields.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(id);
  db.prepare(`UPDATE apps SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getAppById(id);
}

export function deleteAppRow(id) {
  db.prepare('DELETE FROM apps WHERE id = ?').run(id);
}

export function setAppEnvVars(appId, envObj = {}) {
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM env_vars WHERE app_id = ?').run(appId);
    const ins = db.prepare('INSERT INTO env_vars (app_id, key, encrypted_value) VALUES (?, ?, ?)');
    for (const [k, v] of Object.entries(envObj)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
      ins.run(appId, k, encryptValue(String(v ?? '')));
    }
  });
  tx();
}

export function getAppEnvVars(appId) {
  const rows = db.prepare('SELECT key, encrypted_value FROM env_vars WHERE app_id = ?').all(appId);
  const out = {};
  for (const r of rows) {
    out[r.key] = decryptValue(r.encrypted_value);
  }
  return out;
}

export function getAppEnvKeys(appId) {
  return db.prepare('SELECT key FROM env_vars WHERE app_id = ?').all(appId).map((r) => r.key);
}

export function insertDeployment(dep) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO deployments (
      id, app_id, commit_sha, commit_message, trigger, status, image_tag,
      stages_json, logs_text, failure_reason, created_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    dep.id,
    dep.appId,
    dep.commitSha || '',
    dep.commitMessage || '',
    dep.trigger || 'manual',
    dep.status || 'queued',
    dep.imageTag || '',
    JSON.stringify(dep.stages || createInitialStages()),
    dep.logsText || '',
    dep.failureReason || '',
    now,
    dep.finishedAt || ''
  );
  return getDeploymentById(dep.id);
}

export function getDeploymentById(id) {
  return formatDeployment(db.prepare('SELECT * FROM deployments WHERE id = ?').get(id));
}

export function getDeploymentRaw(id) {
  return db.prepare('SELECT * FROM deployments WHERE id = ?').get(id);
}

export function listDeploymentsByApp(appId) {
  return db
    .prepare('SELECT * FROM deployments WHERE app_id = ? ORDER BY created_at DESC LIMIT 30')
    .all(appId)
    .map(formatDeployment);
}

export function countRecentDeploysByUser(userId, sinceIso) {
  return db
    .prepare(`
      SELECT COUNT(*) AS cnt FROM deployments d
      JOIN apps a ON d.app_id = a.id
      WHERE a.user_id = ? AND d.created_at >= ?
    `)
    .get(userId, sinceIso).cnt;
}

export function updateDeployment(id, patch) {
  const fields = [];
  const values = [];
  if (patch.commitSha !== undefined) { fields.push('commit_sha = ?'); values.push(patch.commitSha); }
  if (patch.commitMessage !== undefined) { fields.push('commit_message = ?'); values.push(patch.commitMessage); }
  if (patch.status !== undefined) { fields.push('status = ?'); values.push(patch.status); }
  if (patch.imageTag !== undefined) { fields.push('image_tag = ?'); values.push(patch.imageTag); }
  if (patch.stages !== undefined) { fields.push('stages_json = ?'); values.push(JSON.stringify(patch.stages)); }
  if (patch.logsText !== undefined) { fields.push('logs_text = ?'); values.push(patch.logsText); }
  if (patch.failureReason !== undefined) { fields.push('failure_reason = ?'); values.push(patch.failureReason); }
  if (patch.finishedAt !== undefined) { fields.push('finished_at = ?'); values.push(patch.finishedAt); }
  if (!fields.length) return getDeploymentById(id);
  values.push(id);
  db.prepare(`UPDATE deployments SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getDeploymentById(id);
}

export function markPreviousDeploymentsSuperseded(appId, currentDeployId) {
  db.prepare(`
    UPDATE deployments
    SET status = 'superseded'
    WHERE app_id = ? AND id != ? AND status = 'live'
  `).run(appId, currentDeployId);
}

export function upsertContainer(c) {
  db.prepare(`
    INSERT INTO containers (name, app_id, image, status, health, host_port, cpu_pct, mem_mb, restarts, started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      image = excluded.image,
      status = excluded.status,
      health = excluded.health,
      host_port = excluded.host_port,
      cpu_pct = excluded.cpu_pct,
      mem_mb = excluded.mem_mb,
      restarts = excluded.restarts,
      started_at = excluded.started_at
  `).run(
    c.name,
    c.appId,
    c.image,
    c.status,
    c.health || 'starting',
    c.hostPort,
    c.cpuPct || 0,
    c.memMb || 0,
    c.restarts || 0,
    c.startedAt || new Date().toISOString()
  );
}

export function listContainersByApp(appId) {
  return db
    .prepare('SELECT * FROM containers WHERE app_id = ? ORDER BY name ASC')
    .all(appId)
    .map(formatContainer);
}

export function listAllContainers() {
  return db.prepare('SELECT * FROM containers ORDER BY name ASC').all();
}

export function removeContainerRow(name) {
  db.prepare('DELETE FROM containers WHERE name = ?').run(name);
}

export function getUsedHostPorts() {
  return new Set(db.prepare('SELECT host_port FROM containers').all().map((r) => r.host_port));
}

export function addEvent(appId, level, message) {
  const ts = new Date().toISOString();
  db.prepare('INSERT INTO events (app_id, ts, level, message) VALUES (?, ?, ?, ?)').run(
    appId,
    ts,
    level,
    message
  );
}

export function listEventsByApp(appId, limit = 50) {
  return db
    .prepare('SELECT ts, level, message FROM events WHERE app_id = ? ORDER BY id DESC LIMIT ?')
    .all(appId, limit);
}
