output "main_ip" {
  value = module.main.public_ip
}

# Everything deploy.sh needs, as one JSON document:
#   terraform output -json inventory > inventory.json
output "inventory" {
  value = {
    env    = var.env
    domain = var.domain
    main = {
      name       = "${local.prefix}-main-1"
      public_ip  = module.main.public_ip
      private_ip = lookup(local.private_ip, tostring(module.main.id), null)
    }
    apps = [
      for idx, a in module.app : {
        name       = "${local.prefix}-app-${idx + 1}"
        public_ip  = a.public_ip
        private_ip = lookup(local.private_ip, tostring(a.id), null)
      }
    ]
    standby = var.standby_enabled ? {
      name      = "${local.prefix}-standby-1"
      public_ip = module.standby[0].public_ip
    } : null
  }
}
