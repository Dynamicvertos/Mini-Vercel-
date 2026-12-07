# CloudForge — Mini Deploy Platform & DevOps Automation Showcase

**Author:** Saif Siddique (Reg No: 12308813 | Roll No: 44)  
**Course:** INT333 — DevOps Advance Configuration Management | Lovely Professional University  

CloudForge is a self-hosted, single-EC2 mini PaaS (like a lightweight Render/Vercel) deployed and managed by its own DevOps pipeline:
**Git & GitHub → GitHub Actions → Terraform → AWS EC2 → Ansible → Docker → Nginx**.

It ships in two modes inside a single `web/index.html` UI:
- **Demo Mode:** 100% offline-capable interactive simulation synced across all 19 pages and dashboards (`localStorage` persisted).
- **Live Mode:** Connects directly to the `CloudForge Deploy Engine` API (`/api/*`) running on AWS EC2 to clone public GitHub repos, auto-detect stack, build Docker containers, route via Nginx + `sslip.io`, and auto-recover crashed replicas.

---

## Setup Order (Phases 1–7)

### 1. Provision AWS Infrastructure (Terraform)
1. Copy `terraform/terraform.tfvars.example` to `terraform/terraform.tfvars`.
2. Restrict `ssh_cidr` to your current public IP (`YOUR_IP/32`) and confirm `key_name` (e.g., `int333` in `ap-south-1`).
3. Run:
   ```powershell
   cd terraform
   terraform init
   terraform plan
   terraform apply
   ```
   > **AWS Billing Note:** `t3.small` (2 GB RAM) + 20 GB `gp3` + Elastic IPv4 incurs hourly AWS charges. Set an AWS Billing Alarm in CloudWatch and run `terraform destroy` when finished testing.

### 2. Configure the Server (Ansible — from WSL Ubuntu or GitHub Actions)
1. Update `ansible/inventory.ini` with the `public_ip` output from Terraform.
2. Export environment secrets and run Ansible (via WSL Ubuntu or GitHub Actions):
   ```bash
   export CF_JWT_SECRET="$(openssl rand -hex 32)"
   export CF_ENCRYPTION_KEY="$(openssl rand -hex 32)"
   export CF_INVITE_CODE="CLOUDFORGE-INT333"
   ANSIBLE_HOST_KEY_CHECKING=False ansible-playbook -i ansible/inventory.ini ansible/setup.yml
   ```

### 3. Configure GitHub Actions Secrets
Add these repository secrets in GitHub (`Settings → Secrets and variables → Actions`):
- `AWS_ACCESS_KEY_ID`
- `AWS_SECRET_ACCESS_KEY`
- `SSH_PRIVATE_KEY` (contents of your `.pem` key)
- `EC2_HOST` (Elastic IP from Terraform)
- `CF_JWT_SECRET`, `CF_ENCRYPTION_KEY`, `CF_INVITE_CODE`

Create a `prod` Environment in GitHub with **Required reviewers** enabled so `main` deployments pause for manual approval.

---

## Environment Variables (`api/src/server.js`)

| Variable | Description | Default |
|---|---|---|
| `PORT` | Local loopback API listen port | `4000` |
| `PUBLIC_IP` | EC2 Elastic IP used for `<slug>.<ip>.sslip.io` | `127.0.0.1` |
| `INSTANCE_TYPE` | Reported EC2 instance type | `t3.small` |
| `DB_PATH` | SQLite database file path | `./data/cloudforge.db` |
| `BUILDS_DIR` | Temporary git clone workspace | `/var/cloudforge/builds` |
| `STATE_DIR` | Folder for Terraform/Ansible JSON state files | `/var/cloudforge/state` |
| `NGINX_CONF_DIR` | Directory included by `nginx.conf` | `/etc/nginx/cloudforge.d` |
| `NGINX_ACCESS_LOG` | Structured Nginx log path | `/var/log/nginx/cloudforge_access.log` |
| `JWT_SECRET` | HS256 JWT signing secret | *(required in prod)* |
| `ENCRYPTION_KEY` | 32-byte AES-256-GCM key for env vars | *(required in prod)* |
| `INVITE_CODE` | Signup gate code | `CLOUDFORGE-INT333` |
| `TTL_HOURS` | Optional auto-delete TTL for old apps (`0` = off) | `0` |

---

## Adding a GitHub Webhook for Auto-Deploy
1. Open your app's **Settings** tab in CloudForge and copy the **Webhook URL** and **Webhook Secret**.
2. In your GitHub repo: **Settings → Webhooks → Add webhook**.
3. **Payload URL:** paste the CloudForge Webhook URL (`http://<EC2_IP>/api/webhooks/github/<appId>`).
4. **Content type:** `application/json`.
5. **Secret:** paste the Webhook Secret.
6. Choose **Just the push event** and save.

---

## Testing with Sample Apps
Push `sample-apps/static-site`, `sample-apps/node-hello`, or `sample-apps/flask-hello` to a public GitHub repo (or test locally by opening `web/index.html` in Demo mode).

---

## Known Limitations & Security Trade-offs
1. **Single Server:** Everything runs on one `t3.small` EC2 instance. There is no multi-node scheduler or external managed database.
2. **Public Repos Only:** `GIT_TERMINAL_PROMPT=0` disables interactive auth, so private GitHub repositories fail fast.
3. **Shared Linux Kernel:** User apps run in Docker containers with `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit 200`, and memory/CPU caps, but they still share the host kernel (not Firecracker microVMs).
4. **Docker-Group Trade-off:** The `cloudforge` system user belongs to the `docker` group so it can spawn builds/containers without running the Node.js API as `root`. In a multi-tenant public cloud, Docker socket access is root-equivalent on the host—mitigated here by invite-only registration, strict `spawn` arg arrays, max 3 apps/user, and zero Docker-socket mounts inside user containers.
5. **HTTP + `sslip.io`:** Uses free wildcard DNS `<slug>.<EC2_IP>.sslip.io` over port 80; adding HTTPS requires Certbot/Let's Encrypt or a custom domain.

---

## Curl Cheat Sheet (End-to-End API Verification)

```bash
BASE="http://127.0.0.1:4000/api"

# 1. Health check
curl -s "$BASE/health"

# 2. Register user
TOKEN=$(curl -s -X POST "$BASE/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"username":"saif","password":"password123","inviteCode":"CLOUDFORGE-INT333"}' | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.token)")

# 3. Inspect a public GitHub repo
curl -s -X POST "$BASE/repos/inspect" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"url":"https://github.com/vercel/serve"}'

# 4. Create & deploy an app
APP_JSON=$(curl -s -X POST "$BASE/apps" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"demo-app","repoUrl":"https://github.com/saif-siddique/node-hello","branch":"main","port":3000,"replicas":2,"memoryMb":256,"healthPath":"/health","environment":"prod","autoDeploy":true}')
echo "$APP_JSON"

APP_ID=$(echo "$APP_JSON" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).app.id)")
DEP_ID=$(echo "$APP_JSON" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).deployment.id)")

# 5. Stream live SSE deploy logs
curl -N "$BASE/deployments/$DEP_ID/logs/stream?token=$TOKEN"

# 6. Check containers & kill one to verify auto-recovery
CNAME=$(curl -s "$BASE/apps/$APP_ID/containers" -H "Authorization: Bearer $TOKEN" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8'))[0].name)")
curl -s -X POST "$BASE/apps/$APP_ID/containers/$CNAME/kill" -H "Authorization: Bearer $TOKEN"

# 7. Rollback to a previous deployment
curl -s -X POST "$BASE/apps/$APP_ID/rollback" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"deploymentId\":\"$DEP_ID\"}"

# 8. Delete app cleanly
curl -s -X DELETE "$BASE/apps/$APP_ID" -H "Authorization: Bearer $TOKEN"
```
