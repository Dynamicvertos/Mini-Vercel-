locals {
  effective_ip = var.use_elastic_ip ? aws_eip.cloudforge_eip[0].public_ip : aws_instance.cloudforge_host.public_ip
}

output "instance_id" {
  description = "CloudForge EC2 instance ID"
  value       = aws_instance.cloudforge_host.id
}

output "public_ip" {
  description = "Public IPv4 address for sslip.io wildcard DNS"
  value       = local.effective_ip
}

output "instance_type" {
  description = "EC2 instance type"
  value       = aws_instance.cloudforge_host.instance_type
}

output "control_plane_url" {
  description = "CloudForge Command Center URL"
  value       = "http://${local.effective_ip}"
}

output "ssh_command" {
  description = "SSH command to connect to the CloudForge host"
  value       = "ssh -i C:\\Users\\Saifs\\Downloads\\${var.key_name}.pem ubuntu@${local.effective_ip}"
}
