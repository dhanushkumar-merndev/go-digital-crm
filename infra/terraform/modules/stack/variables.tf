variable "env" {
  type        = string
  description = "production or staging; prefixes every server name."
}

variable "domain" {
  type        = string
  description = "CRM address, e.g. crm.example.com."
}

variable "dns_zone" {
  type        = string
  default     = ""
  description = "Hostinger DNS zone that holds the domain. Empty: point DNS by hand to the main_ip output."
}

variable "admin_cidrs" {
  type        = list(string)
  description = "Addresses allowed to SSH in (your office or VPN), e.g. [\"203.0.113.7/32\"]."

  validation {
    condition     = length(var.admin_cidrs) > 0 && alltrue([for c in var.admin_cidrs : can(cidrhost(c, 0)) && c != "0.0.0.0/0"])
    error_message = "List at least one admin CIDR, and not 0.0.0.0/0."
  }
}

variable "ssh_public_keys" {
  type        = list(string)
  description = "Operator OpenSSH public keys (for root and the deploy user)."

  validation {
    condition     = length(var.ssh_public_keys) > 0 && alltrue([for k in var.ssh_public_keys : can(regex("^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) ", k))])
    error_message = "Give at least one OpenSSH public key."
  }
}

# ---- Contabo (main and app servers) ----

variable "contabo_region" {
  type    = string
  default = "IND"
}

variable "contabo_image_id" {
  type        = string
  description = "Contabo image ID for Ubuntu 24.04 (from the Contabo images API)."
}

variable "main_product_id" {
  type        = string
  description = "Contabo product for the main server (8 vCPU, 16-24 GB, NVMe; final size from the stress test)."
}

variable "app_product_id" {
  type        = string
  default     = ""
  description = "Contabo product for extra app servers. Needed only when app_node_count > 0."
}

variable "app_node_count" {
  type        = number
  default     = 0
  description = "Extra app servers behind Caddy. 0 = everything on the main server."

  validation {
    condition     = var.app_node_count >= 0 && var.app_node_count <= 10
    error_message = "app_node_count must be between 0 and 10."
  }
}

variable "contract_months" {
  type    = number
  default = 1
}

variable "swap_gb" {
  type    = number
  default = 4
}

# ---- Hostinger standby (off at the start) ----

variable "standby_enabled" {
  type    = bool
  default = false
}

variable "standby_plan" {
  type    = string
  default = ""
}

variable "standby_data_center_id" {
  type    = number
  default = 0
}

variable "standby_template_id" {
  type    = number
  default = 0
}
