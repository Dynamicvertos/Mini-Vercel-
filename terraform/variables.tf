variable "aws_region" {
  description = "AWS region to deploy CloudForge"
  type        = string
  default     = "ap-south-1"
}

variable "aws_profile" {
  description = "Local AWS CLI credentials profile name"
  type        = string
  default     = "default"
}

variable "environment" {
  description = "Deployment environment (dev or prod)"
  type        = string
  default     = "prod"
}

variable "instance_type" {
  description = "EC2 instance type (t3.small 2GB RAM recommended so Docker builds do not OOM)"
  type        = string
  default     = "t3.small"
}

variable "root_volume_gb" {
  description = "Root EBS gp3 volume size in GB"
  type        = number
  default     = 20
}

variable "key_name" {
  description = "Existing AWS EC2 key pair name in ap-south-1"
  type        = string
  default     = "int333"
}

variable "ssh_cidr" {
  description = "CIDR allowed to SSH on port 22 (restrict to YOUR_PUBLIC_IP/32)"
  type        = string
  default     = "0.0.0.0/0"
}

variable "use_elastic_ip" {
  description = "Allocate an Elastic IP so sslip.io app URLs stay stable across stop/start (note: AWS charges for public IPv4; set an AWS billing alarm)"
  type        = bool
  default     = true
}
