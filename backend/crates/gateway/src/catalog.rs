//! What can be called: `public` functions (minus extension internals) and the columns of
//! the tables open to direct reads. Loaded at start-up and reloaded when a name is
//! missing (a migration just added it), at most once every few seconds.

use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use sqlx::PgPool;

/// Tables read directly by the web and mobile apps, plus the ones the acceptance scripts and
/// e2e suites read (`bookings`, `lead_requirements`, `stock_units`, `test_drives`,
/// `test_drive_appointments`), and
/// `integration_credentials` for service-key callers (only `service_role` holds a grant on it,
/// so other roles are refused by Postgres). Row-level security applies to every read.
/// Everything else is RPC only.
pub const READABLE_TABLES: &[&str] = &[
    "bookings",
    "branches",
    "connected_accounts",
    "integration_branch_mappings",
    "integration_credentials",
    "lead_api_keys",
    "lead_requirements",
    "leads",
    "notifications",
    "organization_onboarding_documents",
    "organization_onboarding_submissions",
    "organizations",
    "portal_inbox_messages",
    "portal_inbox_sync_state",
    "profiles",
    "quotations",
    "stock_units",
    "teams",
    "test_drive_appointments",
    "test_drives",
    "vehicle_colours",
];

#[derive(Debug, Clone)]
pub struct Arg {
    pub name: String,
    /// Fully qualified type, e.g. `uuid`, `text[]`, `public.lead_temperature`.
    pub ty: String,
}

#[derive(Debug, Clone)]
pub struct Function {
    pub name: String,
    pub args: Vec<Arg>,
    /// The last `defaults` arguments have defaults and may be left out.
    pub defaults: usize,
    pub returns_set: bool,
    pub returns_void: bool,
    /// `stable` or `immutable`: may go to the read copy when one is configured.
    pub read_only: bool,
}

impl Function {
    /// The arguments to pass for these body keys, or the reason they do not fit.
    pub fn bind<'a>(&'a self, keys: &[&str]) -> Result<Vec<&'a Arg>, String> {
        if let Some(unknown) = keys
            .iter()
            .find(|key| !self.args.iter().any(|arg| arg.name == **key))
        {
            return Err(format!("unknown argument {unknown}"));
        }
        let required = self.args.len().saturating_sub(self.defaults);
        if let Some(missing) = self.args[..required]
            .iter()
            .find(|arg| !keys.contains(&arg.name.as_str()))
        {
            return Err(format!("missing argument {}", missing.name));
        }
        Ok(self
            .args
            .iter()
            .filter(|arg| keys.contains(&arg.name.as_str()))
            .collect())
    }

    pub fn signature(&self) -> String {
        let names: Vec<&str> = self.args.iter().map(|arg| arg.name.as_str()).collect();
        format!("public.{}({})", self.name, names.join(", "))
    }
}

#[derive(Debug, Default)]
pub struct CatalogData {
    pub functions: HashMap<String, Arc<Function>>,
    /// table -> column -> qualified type
    pub tables: HashMap<String, HashMap<String, String>>,
}

pub struct Catalog {
    pool: PgPool,
    data: RwLock<Arc<CatalogData>>,
    last_reload: tokio::sync::Mutex<Instant>,
}

const RELOAD_GAP: Duration = Duration::from_secs(5);

impl Catalog {
    pub async fn load(pool: PgPool) -> Result<Self, sqlx::Error> {
        let data = fetch(&pool).await?;
        tracing::info!(
            functions = data.functions.len(),
            tables = data.tables.len(),
            "catalog loaded"
        );
        Ok(Self {
            pool,
            data: RwLock::new(Arc::new(data)),
            last_reload: tokio::sync::Mutex::new(Instant::now()),
        })
    }

    pub fn snapshot(&self) -> Arc<CatalogData> {
        match self.data.read() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    /// Reloads unless another reload happened in the last few seconds.
    pub async fn reload_if_stale(&self) -> Arc<CatalogData> {
        let mut last = self.last_reload.lock().await;
        if last.elapsed() >= RELOAD_GAP {
            *last = Instant::now();
            match fetch(&self.pool).await {
                Ok(data) => {
                    let data = Arc::new(data);
                    if let Ok(mut guard) = self.data.write() {
                        *guard = data.clone();
                    }
                    return data;
                }
                Err(error) => tracing::warn!(%error, "catalog reload failed"),
            }
        }
        self.snapshot()
    }

    pub async fn function(&self, name: &str) -> Option<Arc<Function>> {
        if let Some(function) = self.snapshot().functions.get(name) {
            return Some(function.clone());
        }
        self.reload_if_stale().await.functions.get(name).cloned()
    }
}

async fn fetch(pool: &PgPool) -> Result<CatalogData, sqlx::Error> {
    let mut tx = db::begin_detached(pool).await?;
    // Empty search_path makes format_type schema-qualify every non-catalog type.
    sqlx::query("set local search_path = ''")
        .execute(&mut *tx)
        .await?;
    let rows: Vec<(String, bool, bool, String, i16, Option<Vec<String>>, Option<Vec<String>>, Vec<String>)> =
        sqlx::query_as(
            "select p.proname::text, p.proretset, p.prorettype = 'pg_catalog.void'::pg_catalog.regtype, \
                    p.provolatile::text, p.pronargdefaults, p.proargnames, p.proargmodes::text[], \
                    array(select pg_catalog.format_type(t, null) \
                          from unnest(p.proargtypes::oid[]) with ordinality as u(t, o) order by o) \
             from pg_catalog.pg_proc p \
             join pg_catalog.pg_namespace ns on ns.oid = p.pronamespace \
             where ns.nspname = 'public' and p.prokind = 'f' \
               and p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype \
               and not exists (select 1 from pg_catalog.pg_depend d \
                               where d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass \
                                 and d.objid = p.oid and d.deptype = 'e')",
        )
        .fetch_all(&mut *tx)
        .await?;
    let mut functions = HashMap::new();
    for (name, returns_set, returns_void, volatility, defaults, names, modes, types) in rows {
        let names = names.unwrap_or_default();
        // proargnames covers IN and OUT arguments; proargtypes only the IN ones.
        let input_names: Vec<String> = match modes {
            Some(modes) => names
                .iter()
                .zip(modes.iter())
                .filter(|(_, mode)| matches!(mode.as_str(), "i" | "b" | "v"))
                .map(|(name, _)| name.clone())
                .collect(),
            None => names,
        };
        if input_names.len() != types.len() || input_names.iter().any(String::is_empty) {
            continue; // unnamed arguments cannot be called by name
        }
        let args = input_names
            .into_iter()
            .zip(types)
            .map(|(name, ty)| Arg { name, ty })
            .collect();
        functions.insert(
            name.clone(),
            Arc::new(Function {
                name,
                args,
                defaults: usize::try_from(defaults).unwrap_or(0),
                returns_set,
                returns_void,
                read_only: volatility != "v",
            }),
        );
    }

    let columns: Vec<(String, String, String)> = sqlx::query_as(
        "select c.relname::text, a.attname::text, pg_catalog.format_type(a.atttypid, null) \
         from pg_catalog.pg_attribute a \
         join pg_catalog.pg_class c on c.oid = a.attrelid \
         join pg_catalog.pg_namespace ns on ns.oid = c.relnamespace \
         where ns.nspname = 'public' and c.relname = any($1) and a.attnum > 0 and not a.attisdropped",
    )
    .bind(READABLE_TABLES)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut tables: HashMap<String, HashMap<String, String>> = HashMap::new();
    for (table, column, ty) in columns {
        tables.entry(table).or_default().insert(column, ty);
    }
    Ok(CatalogData {
        functions: functions.into_iter().collect(),
        tables,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn function() -> Function {
        Function {
            name: "f".into(),
            args: vec![
                Arg {
                    name: "a".into(),
                    ty: "uuid".into(),
                },
                Arg {
                    name: "b".into(),
                    ty: "text".into(),
                },
                Arg {
                    name: "c".into(),
                    ty: "integer".into(),
                },
            ],
            defaults: 1,
            returns_set: false,
            returns_void: false,
            read_only: false,
        }
    }

    #[test]
    fn binds_required_and_optional_arguments() {
        let f = function();
        assert_eq!(f.bind(&["a", "b"]).unwrap().len(), 2);
        assert_eq!(f.bind(&["c", "a", "b"]).unwrap().len(), 3);
        assert!(f.bind(&["a"]).unwrap_err().contains("missing argument b"));
        assert!(
            f.bind(&["a", "b", "z"])
                .unwrap_err()
                .contains("unknown argument z")
        );
    }
}
