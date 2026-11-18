# The whole server layout for one environment:
#   main-1        Contabo, runs everything (compose profile "main")
#   app-1..N      Contabo, stateless app services only, joined by a private network
#   standby-1     Hostinger, optional, database copy over WireGuard
# Holds no application secrets: prod.env goes to the servers through deploy.sh.
terraform {
  required_providers {
    contabo   = { source = "contabo/contabo", version = "~> 0.1.44" }
    hostinger = { source = "hostinger/hostinger", version = "~> 0.1.23" }
  }
}

locals {
  prefix = "gdm-${var.env}"

  template = "${path.module}/../../templates/bootstrap.sh.tftpl"
  bootstrap_common = {
    deploy_ssh_keys = var.ssh_public_keys
    admin_cidrs     = var.admin_cidrs
    swap_gb         = var.swap_gb
  }
}

check "app_product_set" {
  assert {
    condition     = var.app_node_count == 0 || var.app_product_id != ""
    error_message = "Set app_product_id when app_node_count > 0."
  }
}

check "standby_settings_set" {
  assert {
    condition     = !var.standby_enabled || (var.standby_plan != "" && var.standby_data_center_id > 0 && var.standby_template_id > 0)
    error_message = "Set standby_plan, standby_data_center_id and standby_template_id when standby_enabled = true."
  }
}

resource "contabo_secret" "ssh" {
  count = length(var.ssh_public_keys)
  name  = "${local.prefix}-ssh-${count.index}"
  type  = "ssh"
  value = var.ssh_public_keys[count.index]
}

module "main" {
  source         = "../contabo-node"
  name           = "${local.prefix}-main-1"
  product_id     = var.main_product_id
  image_id       = var.contabo_image_id
  region         = var.contabo_region
  period         = var.contract_months
  ssh_secret_ids = [for s in contabo_secret.ssh : tonumber(s.id)]
  # Contabo private networks hand out 10.x addresses. WireGuard from the standby is opened
  # by the provider firewall below, so the host accepts it from anywhere.
  user_data = templatefile(local.template, merge(local.bootstrap_common, {
    role = "main", hostname = "${local.prefix}-main-1", private_cidr = "10.0.0.0/8", wireguard_peers = ["0.0.0.0/0"]
  }))
}

module "app" {
  source         = "../contabo-node"
  count          = var.app_node_count
  name           = "${local.prefix}-app-${count.index + 1}"
  product_id     = var.app_product_id
  image_id       = var.contabo_image_id
  region         = var.contabo_region
  period         = var.contract_months
  ssh_secret_ids = [for s in contabo_secret.ssh : tonumber(s.id)]
  user_data = templatefile(local.template, merge(local.bootstrap_common, {
    role = "app", hostname = "${local.prefix}-app-${count.index + 1}", private_cidr = "10.0.0.0/8", wireguard_peers = []
  }))
}

locals {
  contabo_ids = concat([tonumber(module.main.id)], [for a in module.app : tonumber(a.id)])
}

resource "contabo_private_network" "this" {
  name         = "${local.prefix}-private"
  description  = "GDM ${var.env}: app servers to the main server"
  region       = var.contabo_region
  instance_ids = local.contabo_ids
}

locals {
  private_ip = {
    for i in contabo_private_network.this.instances :
    tostring(i.instance_id) => try(i.private_ip_config[0].v4[0].ip, null)
  }
}

# Provider firewalls in front of the servers. The host firewall (bootstrap) repeats these.
resource "contabo_firewall" "main" {
  name         = "${local.prefix}-main"
  status       = "active"
  instance_ids = [tonumber(module.main.id)]

  rules {
    inbound {
      action     = "accept"
      protocol   = "tcp"
      dest_ports = ["22"]
      status     = "active"
      src_cidr { ipv4 = var.admin_cidrs }
    }
    inbound {
      action     = "accept"
      protocol   = "tcp"
      dest_ports = ["80", "443"]
      status     = "active"
      src_cidr { ipv4 = ["0.0.0.0/0"] }
    }
    inbound {
      action     = "accept"
      protocol   = "udp"
      dest_ports = ["443"]
      status     = "active"
      src_cidr { ipv4 = ["0.0.0.0/0"] }
    }
    dynamic "inbound" {
      for_each = var.standby_enabled ? [1] : []
      content {
        action     = "accept"
        protocol   = "udp"
        dest_ports = ["51820"]
        status     = "active"
        src_cidr { ipv4 = ["${module.standby[0].public_ip}/32"] }
      }
    }
  }
}

resource "contabo_firewall" "app" {
  count        = var.app_node_count > 0 ? 1 : 0
  name         = "${local.prefix}-app"
  status       = "active"
  instance_ids = [for a in module.app : tonumber(a.id)]

  rules {
    inbound {
      action     = "accept"
      protocol   = "tcp"
      dest_ports = ["22"]
      status     = "active"
      src_cidr { ipv4 = var.admin_cidrs }
    }
  }
}

module "standby" {
  source          = "../hostinger-node"
  count           = var.standby_enabled ? 1 : 0
  name            = "${local.prefix}-standby-1.${var.domain}"
  plan            = var.standby_plan
  data_center_id  = var.standby_data_center_id
  template_id     = var.standby_template_id
  ssh_public_keys = var.ssh_public_keys
  # The standby has no provider firewall (none in the released provider), so its host
  # firewall accepts WireGuard only from the main server.
  bootstrap_script = templatefile(local.template, merge(local.bootstrap_common, {
    role            = "standby", hostname = "${local.prefix}-standby-1", private_cidr = "10.99.0.0/24",
    wireguard_peers = compact([module.main.public_ip == null ? "" : "${module.main.public_ip}/32"])
  }))
}

resource "hostinger_dns_record" "crm" {
  count     = var.dns_zone != "" ? 1 : 0
  zone      = var.dns_zone
  name      = trimsuffix(trimsuffix(var.domain, var.dns_zone), ".") == "" ? "@" : trimsuffix(trimsuffix(var.domain, var.dns_zone), ".")
  type      = "A"
  value     = module.main.public_ip
  ttl       = 300
  overwrite = true
}
