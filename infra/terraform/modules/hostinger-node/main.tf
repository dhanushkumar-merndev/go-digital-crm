# One Hostinger VPS (used for the standby). Creating it buys a subscription.
terraform {
  required_providers {
    hostinger = { source = "hostinger/hostinger", version = "~> 0.1.23" }
  }
}

variable "name" {
  type        = string
  description = "Hostname, e.g. gdm-standby-1.example.com."
}

variable "plan" {
  type        = string
  description = "Hostinger plan ID, e.g. hostingercom-vps-kvm2-usd-1m. No default: pick it deliberately."
}

variable "data_center_id" {
  type        = number
  description = "Hostinger data centre ID (read from the hostinger_vps_data_centers data source)."
}

variable "template_id" {
  type        = number
  description = "Hostinger OS template ID for Ubuntu 24.04 or Debian 12 (hostinger_vps_templates)."
}

variable "ssh_public_keys" {
  type        = list(string)
  description = "OpenSSH public keys for root."
}

variable "bootstrap_script" {
  type        = string
  description = "Rendered bootstrap script; must start with a shebang."
}

resource "hostinger_vps_post_install_script" "bootstrap" {
  name    = "${var.name}-bootstrap"
  content = var.bootstrap_script
}

resource "hostinger_vps_ssh_key" "operator" {
  count = length(var.ssh_public_keys)
  name  = "${var.name}-ssh-${count.index}"
  key   = var.ssh_public_keys[count.index]
}

resource "hostinger_vps" "this" {
  plan                   = var.plan
  data_center_id         = var.data_center_id
  template_id            = var.template_id
  hostname               = var.name
  ssh_key_ids            = [for k in hostinger_vps_ssh_key.operator : tonumber(k.id)]
  post_install_script_id = tonumber(hostinger_vps_post_install_script.bootstrap.id)

  # These only matter at install time; changing them later must not rebuild the standby.
  lifecycle {
    ignore_changes = [post_install_script_id, template_id, ssh_key_ids, password]
  }
}

# hostinger/hostinger 0.1.23 has no firewall resource (it exists only in unreleased code),
# so the standby relies on the host firewall from the bootstrap script: SSH from
# admin_cidrs, WireGuard from the main server, everything else dropped.

output "id" {
  value = hostinger_vps.this.id
}

output "public_ip" {
  value = hostinger_vps.this.ipv4_address
}
