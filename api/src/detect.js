import fs from 'node:fs';
import path from 'node:path';

export function buildDockerfilePreview(type, opts = {}) {
  const port = Number(opts.port) || (type === 'python' ? 5000 : type === 'static' ? 80 : 3000);
  if (type === 'node') {
    const buildStep = opts.hasBuildScript ? 'RUN npm run build\n' : '';
    return [
      'FROM node:22-alpine',
      'WORKDIR /app',
      'COPY package*.json ./',
      'RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi',
      'COPY . .',
      buildStep.trimEnd(),
      `ENV PORT=${port}`,
      `EXPOSE ${port}`,
      `CMD ["sh", "-c", "${opts.startCommand || 'npm start'}"]`,
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (type === 'python') {
    const cmd = opts.startCommand || `gunicorn -b 0.0.0.0:${port} app:app`;
    return [
      'FROM python:3.12-slim',
      'WORKDIR /app',
      'COPY requirements.txt ./',
      'RUN pip install --no-cache-dir -r requirements.txt',
      'COPY . .',
      `ENV PORT=${port}`,
      `EXPOSE ${port}`,
      `CMD ["sh", "-c", "${cmd}"]`,
    ].join('\n');
  }
  if (type === 'static') {
    return [
      'FROM nginxinc/nginx-unprivileged:alpine',
      'COPY . /usr/share/nginx/html',
      'EXPOSE 8080',
    ].join('\n');
  }
  return '';
}

export function detectStack(workDir) {
  const warnings = [];
  const dockerfilePath = path.join(workDir, 'Dockerfile');
  if (fs.existsSync(dockerfilePath)) {
    const content = fs.readFileSync(dockerfilePath, 'utf8');
    const exposeMatch = content.match(/^\s*EXPOSE\s+(\d+)/im);
    const port = exposeMatch ? Number(exposeMatch[1]) : 3000;
    return {
      type: 'dockerfile',
      port,
      startCommand: 'Defined in Dockerfile',
      dockerfilePreview: content,
      warnings,
      hasDockerfile: true,
    };
  }

  const pkgPath = path.join(workDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    let pkg = {};
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch {
      warnings.push('package.json could not be parsed cleanly; defaulting to npm start on port 3000.');
    }
    const scripts = pkg.scripts || {};
    const hasBuildScript = Boolean(scripts.build);
    let startCommand = scripts.start ? 'npm start' : 'node server.js';
    if (!scripts.start) {
      if (fs.existsSync(path.join(workDir, 'index.js'))) startCommand = 'node index.js';
      else if (fs.existsSync(path.join(workDir, 'app.js'))) startCommand = 'node app.js';
      else if (pkg.main) startCommand = `node ${pkg.main}`;
      warnings.push(`No "start" script in package.json; using "${startCommand}".`);
    }
    const port = 3000;
    return {
      type: 'node',
      port,
      startCommand,
      dockerfilePreview: buildDockerfilePreview('node', { port, startCommand, hasBuildScript }),
      warnings,
      hasDockerfile: false,
    };
  }

  const reqPath = path.join(workDir, 'requirements.txt');
  if (fs.existsSync(reqPath)) {
    const reqs = fs.readFileSync(reqPath, 'utf8').toLowerCase();
    const port = 5000;
    let startCommand = `python app.py`;
    if (reqs.includes('gunicorn')) {
      const moduleName = fs.existsSync(path.join(workDir, 'app.py'))
        ? 'app:app'
        : fs.existsSync(path.join(workDir, 'main.py'))
          ? 'main:app'
          : 'wsgi:app';
      startCommand = `gunicorn -b 0.0.0.0:${port} ${moduleName}`;
    } else if (fs.existsSync(path.join(workDir, 'main.py'))) {
      startCommand = 'python main.py';
    }
    return {
      type: 'python',
      port,
      startCommand,
      dockerfilePreview: buildDockerfilePreview('python', { port, startCommand }),
      warnings,
      hasDockerfile: false,
    };
  }

  const indexPath = path.join(workDir, 'index.html');
  if (fs.existsSync(indexPath)) {
    return {
      type: 'static',
      port: 8080,
      startCommand: 'nginx -g "daemon off;"',
      dockerfilePreview: buildDockerfilePreview('static', { port: 8080 }),
      warnings,
      hasDockerfile: false,
    };
  }

  return {
    type: 'unknown',
    port: 3000,
    startCommand: '',
    dockerfilePreview: '',
    warnings: [
      'Could not detect Dockerfile, package.json, requirements.txt, or index.html in this directory.',
      'Fix hint: add a Dockerfile or set Root Directory to the subfolder containing your app.',
    ],
    hasDockerfile: false,
  };
}
