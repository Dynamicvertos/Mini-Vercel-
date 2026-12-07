data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"] # Canonical

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

resource "aws_vpc" "cloudforge_vpc" {
  cidr_block           = "10.210.0.0/16"
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = {
    Name        = "cloudforge-${var.environment}-vpc"
    Project     = "CloudForge"
    Environment = var.environment
  }
}

resource "aws_internet_gateway" "cloudforge_igw" {
  vpc_id = aws_vpc.cloudforge_vpc.id
  tags = {
    Name    = "cloudforge-${var.environment}-igw"
    Project = "CloudForge"
  }
}

resource "aws_subnet" "cloudforge_public" {
  vpc_id                  = aws_vpc.cloudforge_vpc.id
  cidr_block              = "10.210.1.0/24"
  availability_zone       = "${var.aws_region}a"
  map_public_ip_on_launch = true

  tags = {
    Name    = "cloudforge-${var.environment}-public-subnet"
    Project = "CloudForge"
  }
}

resource "aws_route_table" "cloudforge_rt" {
  vpc_id = aws_vpc.cloudforge_vpc.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.cloudforge_igw.id
  }
  tags = {
    Name    = "cloudforge-${var.environment}-rt"
    Project = "CloudForge"
  }
}

resource "aws_route_table_association" "cloudforge_rta" {
  subnet_id      = aws_subnet.cloudforge_public.id
  route_table_id = aws_route_table.cloudforge_rt.id
}

resource "aws_security_group" "cloudforge_sg" {
  name        = "cloudforge-${var.environment}-sg"
  description = "CloudForge single-node control plane security group (ports 22, 80, 443)"
  vpc_id      = aws_vpc.cloudforge_vpc.id

  ingress {
    description = "SSH restricted to admin CIDR"
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = [var.ssh_cidr]
  }

  ingress {
    description = "HTTP ingress for Nginx reverse proxy and sslip.io apps"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  ingress {
    description = "HTTPS ingress"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name        = "cloudforge-${var.environment}-sg"
    Project     = "CloudForge"
    Environment = var.environment
  }
}

resource "aws_instance" "cloudforge_host" {
  ami                                  = data.aws_ami.ubuntu.id
  instance_type                        = var.instance_type
  key_name                             = var.key_name
  subnet_id                            = aws_subnet.cloudforge_public.id
  vpc_security_group_ids               = [aws_security_group.cloudforge_sg.id]
  associate_public_ip_address          = true
  instance_initiated_shutdown_behavior = "stop"

  root_block_device {
    volume_size           = var.root_volume_gb
    volume_type           = "gp3"
    delete_on_termination = true
  }

  tags = {
    Name        = "cloudforge-${var.environment}-host"
    Project     = "CloudForge"
    Environment = var.environment
    Owner       = "Saif Siddique (12308813)"
  }
}

# Note: AWS charges hourly for public IPv4 / Elastic IPs. Check current ap-south-1 pricing and set a billing alarm.
resource "aws_eip" "cloudforge_eip" {
  count    = var.use_elastic_ip ? 1 : 0
  instance = aws_instance.cloudforge_host.id
  domain   = "vpc"

  tags = {
    Name        = "cloudforge-${var.environment}-eip"
    Project     = "CloudForge"
    Environment = var.environment
  }
}
