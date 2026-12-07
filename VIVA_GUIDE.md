# CloudForge — 7-Minute Presentation Talk Track, Tough Q&A & Checklist

## 1. 7-Minute Talk Track

### Opening Hook (0:00 – 0:45) — *Start on `#/home`, click "Start the demo"*
> "Every software team starts the same way: a developer writes an app, SSHs into a server, installs Node or Python by hand, edits Nginx config, restarts a process, and hopes nothing breaks. Within weeks, staging and production drift apart, a single crash causes downtime, and every release takes hours of manual work.  
> I built **CloudForge** to solve this end-to-end: one `git push`—or pasting any public GitHub URL—provisions infrastructure with Terraform, configures the server with Ansible, builds isolated Docker containers, load-balances them with Nginx, and self-heals on crash."

### Act 1: The Pain & Architecture (0:45 – 2:00)
- **Click `#/problem`:** Click **"Run Manual Deployment"**. Point out the timer accelerating toward ~3 hours as real-world errors pop up (`apt lock held`, `port 80 in use`, `forgot to restart service`).
- **Click `#/architecture`:** Show the animated 7-tool pipeline (`Git -> GitHub Actions -> Terraform -> EC2 -> Ansible -> Docker -> Nginx`). Click the **Terraform** and **Nginx** nodes to show the side panel explaining *why* each tool exists and which file in the repo implements it. Switch to the **"Deploy-any-repo flow"** tab to introduce the live PaaS capability.

### Act 2: 60-Second End-to-End Automation (2:00 – 3:15)
- **Click `#/demo`:** Click **"Launch 60-Second CloudForge Demo"** (at 2x speed if short on time).
- Narrate as the pipeline runs: *"GitHub Actions checks out the repo -> Terraform creates the EC2 host and security group -> Ansible idempotently installs Docker and Nginx -> Docker starts two app replicas -> Nginx balances traffic between `app-1` and `app-2`."*

### Act 3: LIVE MOMENT — Deploy Any Repo + Chaos Self-Healing (3:15 – 5:30)
*(If Live backend is running, keep the top-bar switch on **LIVE**. If Wi-Fi or AWS drops, flip the top-bar switch to **DEMO** and say openly: "Network/EC2 is unreachable, so I'm switching to the exact offline simulation backed by our identical Engine interface.")*
1. **Click `#/deploy`:** Click one of the sample repo chips (e.g., `node-hello`), click **Inspect**. Show auto-detected runtime, port, and generated Dockerfile.
2. Step through **PROD (2 replicas)** so the live Nginx upstream preview updates to 2 local ports. Click **Deploy**.
3. Watch the 8-stage timeline (`queued -> clone -> detect -> build -> start -> route -> health -> live`) stream real logs.
4. Open the generated `<slug>.<EC2_IP>.sslip.io` URL (or mock preview in Demo mode).
5. **Go to App Detail -> Overview (or `#/docker`)** and click **"Kill a container"**. Show the container drop, `docker` restart policy bring it back within seconds, restart count increment, and **Nginx (`#/nginx`)** route around the failed node with `max_fails=2` and `proxy_next_upstream` so users see zero downtime.

### Act 4: Tool Deep-Dive & Proof (5:30 – 6:45)
- Briefly open **`#/terraform`** -> click **Simulate Drift** -> show `~ update in-place` -> **Apply** to fix.
- Briefly open **`#/ansible`** -> show **Idempotency Demo** (1st run `changed=N`, 2nd run `changed=0`).
- Open **`#/results`** to show the Before vs After table.

### Closing Line (6:45 – 7:00)
> "CloudForge isn't just a slide deck—the Command Center and Deploy Engine are themselves provisioned and deployed by the same Terraform, Ansible, Docker, Nginx, and GitHub Actions pipeline that powers user apps. Thank you—I'm ready for your questions."

---

## 2. 8 Tough Follow-Up Questions & Model Answers

1. **Why use Terraform instead of clicking in the AWS Console?**  
   Clicking creates undocumented "snowflake" infrastructure that cannot be reviewed in PRs, reproduced for staging, or cleanly torn down. Terraform stores desired infrastructure as code in `terraform/main.tf` and tracks reality in state—allowing drift detection and one-command `destroy`/`recreate`.

2. **What is idempotency in Ansible, and why does it matter?**  
   Idempotency means running a playbook 1 time or 100 times produces the exact same end state without errors or duplicate side effects. On run 1 Ansible reports `changed=N`; on run 2 it reports `changed=0` because it checks state (e.g., `/swapfile` exists, `nginx` is running) before acting.

3. **Terraform vs Ansible — why use both instead of just one?**  
   Terraform excels at **cloud lifecycle orchestration** (VPCs, Security Groups, EC2 instances, Elastic IPs, tracking state graphs). Ansible excels at **inside-the-OS configuration management** (apt packages, swap files, systemd units, config templates, service reloads). Terraform builds the house; Ansible furnishes it.

4. **Why put Nginx in front of Docker containers instead of exposing container ports directly?**  
   Exposing container ports publicly breaks zero-downtime deploys and locks you to single ports. Binding containers strictly to `127.0.0.1:20000-29999` and putting Nginx on port 80 gives: (a) host-based routing via `<slug>.<ip>.sslip.io`, (b) blue/green upstream swapping with `nginx -t` validation before reload, (c) passive health failover (`max_fails=2`, `proxy_next_upstream`), and (d) SSE/WebSocket proxying.

5. **What happens step-by-step when a container crashes?**  
   Every container runs with `--restart unless-stopped`. If the process exits or is killed, Docker immediately restarts it locally while Nginx stops sending traffic to that port after `max_fails=2` (`fail_timeout=10s`), routing requests to the healthy replica. Every 10 seconds, `monitor.js` inspects `RestartCount` and records an event in SQLite; if all replicas fail 3 checks in a row, the app status updates to `degraded`.

6. **What happens if someone deploys broken code or a build that fails health checks?**  
   CloudForge deploys **blue/green**: new containers start on fresh loopback ports *before* touching the old containers or live Nginx upstream. In the `health` stage, CloudForge polls `HEALTHPATH` for 30s. If it fails, it captures the container's last logs, removes the failed new containers, restores the previous Nginx config, marks the deployment `failed`, and keeps the old version serving with zero downtime. Rollback to any retained image tag is one click.

7. **You're letting users paste arbitrary GitHub repos—how do you stop malicious code from harming your EC2 host?**  
   Defense-in-depth at multiple layers: (a) invite-code gated registration + per-user limits (max 3 apps, 10 deploys/hr) + AES-256-GCM encrypted env vars; (b) strict GitHub URL regex + `spawn` with argument arrays only (zero shell injection) + 300 MB repo size cap + 10 min build timeout; (c) containers run with `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit 200`, `--memory` and `--cpus` caps, loopback-only ports, and never mount `/var/run/docker.sock`.

8. **What would you change to take CloudForge from a single-EC2 college/demo platform to real multi-tenant production?**  
   (a) Replace single-server Docker with isolated Firecracker microVMs (or ECS/Kubernetes nodes) so tenants don't share a Linux kernel; (b) move SQLite and in-memory build queue to managed Postgres + Redis/BullMQ across separate builder workers; (c) store images in a private registry (AWS ECR) instead of local Docker cache; (d) add Let's Encrypt TLS termination + CloudWatch/Prometheus metrics and S3 log archiving.

---

## 3. Post-Finish Replacement Checklist

Before your presentation or final submission, update these values inside `web/index.html` (`CONFIG` object at the top) and `terraform/terraform.tfvars`:

- [ ] `CONFIG.EC2_IP` -> Replace with your real Elastic IP from `terraform output public_ip`
- [ ] `CONFIG.GITHUB_REPO` -> Replace with your actual GitHub repository (`owner/repo`)
- [ ] `CONFIG.SAMPLE_REPOS` -> Push `sample-apps/*` to public GitHub repos and update the URLs if desired
- [ ] `CONFIG.METRICS` -> Replace placeholder timings (`"Placeholder, replace with my measured value"`) with your real timed deployment durations and tag `"Measured"`
- [ ] `terraform/terraform.tfvars` -> Set `ssh_cidr` to your current `/32` public IP and verify `key_name` (`int333`)
- [ ] AWS Console -> Configure an AWS Billing Alarm (e.g., \$5 threshold) and verify GitHub Secrets (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `SSH_PRIVATE_KEY`, `CF_*`)
