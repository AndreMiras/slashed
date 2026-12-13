locals {
  indexer_env_defaults = {
    FETCH_BATCH_SIZE         = "10"
    PROCESS_CHAIN_BATCH_SIZE = "100"
  }
  indexer_chain_env_overrides = {
    cosmoshub = {
      FETCH_BATCH_SIZE               = "1"
      RPC_MIN_INTERVAL_MS            = "1500"
      CATCHUP_WINDOW_HEIGHTS         = "10000"
      CATCHUP_INVOCATION_BUDGET_MS   = "2400000"
      CATCHUP_WINDOW_BUDGET_MS       = "600000"
      CATCHUP_LEASE_MS               = "300000"
      CATCHUP_RENEW_INTERVAL_MS      = "60000"
      CATCHUP_MAX_TRANSITIONS        = "8"
      CATCHUP_SEQUENTIAL_MAX_HEIGHTS = "100"
    }
  }
}

resource "google_cloud_run_v2_job" "indexer" {
  for_each = toset(var.chains)
  name     = "${var.service_name}-indexer-${each.key}-cloud-run-job"
  location = var.region
  template {
    parallelism = 1
    task_count  = 1
    labels = {
      chain = each.key
    }
    template {
      timeout         = "${var.run_job_timeout * 60}s"
      max_retries     = 1
      service_account = var.client_email
      containers {
        image = local.indexer_image
        env {
          name  = "CHAIN_NAME"
          value = each.key
        }
        env {
          name = "SUPABASE_URL"
          value_source {
            secret_key_ref {
              secret  = data.google_secret_manager_secret.supabase_url.secret_id
              version = "latest"
            }
          }
        }
        env {
          name = "SUPABASE_SERVICE_ROLE_KEY"
          value_source {
            secret_key_ref {
              secret  = data.google_secret_manager_secret.supabase_service_role_key.secret_id
              version = "latest"
            }
          }
        }
        env {
          name = "TENDERMINT_RPC_URL"
          value_source {
            secret_key_ref {
              secret  = data.google_secret_manager_secret.tendermint_rpc[each.key].secret_id
              version = "latest"
            }
          }
        }
        dynamic "env" {
          for_each = merge(
            local.indexer_env_defaults,
            lookup(local.indexer_chain_env_overrides, each.key, {})
          )
          content {
            name  = env.key
            value = env.value
          }
        }
      }
    }
  }
}
