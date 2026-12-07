# Pause CloudForge EC2 host (stops hourly t3.small compute billing while keeping your Elastic IP, SQLite DB, and Docker containers)
$tfDir = Join-Path $PSScriptRoot "terraform"
$instanceId = (terraform -chdir="$tfDir" output -raw instance_id)
if (-not $instanceId) { Write-Error "No EC2 instance found in Terraform state."; exit 1 }
Write-Host "Stopping EC2 instance $instanceId..." -ForegroundColor Yellow
aws ec2 stop-instances --region ap-south-1 --instance-ids $instanceId
aws ec2 wait instance-stopped --region ap-south-1 --instance-ids $instanceId
Write-Host "CloudForge EC2 is PAUSED (stopped). Run .\resume-ec2.ps1 whenever you want it back online!" -ForegroundColor Green
