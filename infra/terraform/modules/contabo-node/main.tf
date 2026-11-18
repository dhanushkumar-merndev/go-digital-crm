# One Contabo VPS, prepared by the shared bootstrap script. Creating it orders a server.
terraform {
  required_providers {
    contabo = { source = "contabo/contabo", version = "~> 0.1.44" }
  }
}

variable "name" {
  type        = string
  description = "Display name and hostname, e.g. gdm-main-1."
}

variable "product_id" {
  type        = string
  description = "Contabo product ID for the plan (see the Contabo API product list). No default: pick it deliberately."
}

variable "image_id" {
  type        = string
  description = "Contabo image ID (Ubuntu 24.04 or Debian 12). Read it from the Contabo images API."
}

variable "region" {
  type        = string
  description = "Contabo region, e.g. IND."
}

variable "period" {
  type        = number
  default     = 1
  description = "Contract period in months: 1, 3, 6 or 12."
}

variable "ssh_secret_ids" {
  type        = list(number)
  description = "IDs of contabo_secret SSH keys for root."
}

variable "user_data" {
  type        = string
  description = "Rendered bootstrap script."
}

resource "contabo_instance" "this" {
  display_name = var.name
  product_id   = var.product_id
  image_id     = var.image_id
  region       = var.region
  period       = var.period
  ssh_keys     = var.ssh_secret_ids
  user_data    = var.user_data

  # Changing any of these makes Contabo reinstall the server and wipe its disk. They only
  # matter on first boot, so later edits are ignored on purpose; to apply them, replace the
  # server deliberately with `terraform apply -replace=...`.
  lifecycle {
    ignore_changes  = [user_data, image_id, ssh_keys, root_password]
    prevent_destroy = false
  }
}

output "id" {
  value = contabo_instance.this.id
}

output "public_ip" {
  value = try(contabo_instance.this.ip_config[0].v4[0].ip, null)
}
