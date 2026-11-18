# GDM production servers. Credentials come from the environment, never from files in git:
#   export CNTB_OAUTH2_CLIENT_ID=... CNTB_OAUTH2_CLIENT_SECRET=... CNTB_OAUTH2_USER=... CNTB_OAUTH2_PASS=...
#   export HOSTINGER_API_TOKEN=...
# Then: terraform init && terraform plan -var-file=production.tfvars
# Creating servers orders and pays for them. Read the plan before applying.
terraform {
  required_version = ">= 1.9"
  required_providers {
    contabo   = { source = "contabo/contabo", version = "~> 0.1.44" }
    hostinger = { source = "hostinger/hostinger", version = "~> 0.1.23" }
  }
  # State holds server IDs and IP addresses, not application secrets. Keep it out of git;
  # for a team, move it to an S3 backend (the backup bucket under a separate prefix).
  backend "local" {
    path = "terraform.tfstate"
  }
}

provider "contabo" {}
provider "hostinger" {}

module "stack" {
  source = "../../modules/stack"

  env             = "production"
  domain          = var.domain
  dns_zone        = var.dns_zone
  admin_cidrs     = var.admin_cidrs
  ssh_public_keys = var.ssh_public_keys

  contabo_region   = var.contabo_region
  contabo_image_id = var.contabo_image_id
  main_product_id  = var.main_product_id
  app_product_id   = var.app_product_id
  app_node_count   = var.app_node_count
  contract_months  = var.contract_months

  standby_enabled        = var.standby_enabled
  standby_plan           = var.standby_plan
  standby_data_center_id = var.standby_data_center_id
  standby_template_id    = var.standby_template_id
}

output "main_ip" {
  value = module.stack.main_ip
}

output "inventory" {
  value = module.stack.inventory
}
