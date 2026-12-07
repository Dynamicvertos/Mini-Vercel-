# Resume CloudForge EC2 host (starts EC2 with the same Elastic IP; Docker, Nginx, and CloudForge API auto-start via systemd)
$tfDir = Join-Path $PSScriptRoot "terraform"
$instanceId = (terraform -chdir="$tfDir" output -raw instance_id)
$publicIp = (terraform -chdir="$tfDir" output -raw public_ip)
if (-not $instanceId) { Write-Error "No EC2 instance found in Terraform state."; exit 1 }
Write-Host "Starting EC2 instance $instanceId..." -ForegroundColor Cyan
aws ec2 start-instances --region ap-south-1 --instance-ids $instanceId
aws ec2 wait instance-running --region ap-south-1 --instance-ids $instanceId
Write-Host "Waiting 15s for cloudforge-api & Nginx to finish booting..." -ForegroundColor Cyan
Start-Sleep -Seconds 15
Write-Host "CloudForge is LIVE again at: http://$publicIp" -ForegroundColor Green
