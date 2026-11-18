variable "domain" { type = string }
variable "dns_zone" {
  type    = string
  default = ""
}
variable "admin_cidrs" { type = list(string) }
variable "ssh_public_keys" { type = list(string) }
variable "contabo_region" {
  type    = string
  default = "IND"
}
variable "contabo_image_id" { type = string }
variable "main_product_id" { type = string }
variable "app_product_id" {
  type    = string
  default = ""
}
variable "app_node_count" {
  type    = number
  default = 0
}
variable "contract_months" {
  type    = number
  default = 1
}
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
