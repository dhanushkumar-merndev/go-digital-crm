//! `GET|HEAD /rest/v1/{table}`: the read-only subset of PostgREST the apps use, on the
//! tables in `catalog::READABLE_TABLES`. No writes and no embedded resources; anything
//! outside the subset is a 400, never a guess. RLS decides which rows come back.
//!
//! Supported: `select=a,b,alias:c,*`; filters `eq neq gt gte lt lte like ilike in is`,
//! each optionally `not.`; `or=(...)`/`and=(...)` with nesting; JSON paths
//! (`config->>mode`); `order=a.desc.nullslast,b`; `limit`, `offset`;
//! `Prefer: count=exact`; `Accept: application/vnd.pgrst.object+json` (`.single()`).

use std::collections::HashMap;
use std::fmt::Write as _;

use axum::http::StatusCode;

use crate::error::GatewayError;
use crate::rpc::quote_ident;

/// Supabase's default `db-max-rows`.
pub const MAX_ROWS: u64 = 1000;

#[derive(Debug, Default)]
pub struct TableQuery {
    pub sql_select: String,
    pub sql_where: String,
    pub sql_order: String,
    pub params: Vec<Param>,
    pub limit: u64,
    pub offset: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Param {
    Text(String),
    List(Vec<String>),
}

struct Builder<'a> {
    columns: &'a HashMap<String, String>,
    params: Vec<Param>,
}

fn bad(message: impl Into<String>) -> GatewayError {
    GatewayError::bad_request(message)
}

fn unknown_column(name: &str) -> GatewayError {
    GatewayError::new(
        StatusCode::BAD_REQUEST,
        "42703",
        format!("column {name} does not exist"),
    )
}

fn is_plain_key(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

impl Builder<'_> {
    fn push(&mut self, param: Param) -> usize {
        self.params.push(param);
        self.params.len()
    }

    /// `col` or `col->a->>b`: the SQL expression and the type to cast a value to.
    fn operand(&self, raw: &str) -> Result<(String, String), GatewayError> {
        let first_arrow = raw.find("->").unwrap_or(raw.len());
        let (column, mut path) = raw.split_at(first_arrow);
        let ty = self
            .columns
            .get(column)
            .ok_or_else(|| unknown_column(column))?;
        let mut expr = quote_ident(column);
        let mut value_type = ty.clone();
        while !path.is_empty() {
            let (arrow, rest) = if let Some(rest) = path.strip_prefix("->>") {
                ("->>", rest)
            } else if let Some(rest) = path.strip_prefix("->") {
                ("->", rest)
            } else {
                return Err(bad(format!("invalid JSON path in {raw}")));
            };
            let end = rest.find("->").unwrap_or(rest.len());
            let (key, next) = rest.split_at(end);
            if !is_plain_key(key) {
                return Err(bad(format!("invalid JSON path in {raw}")));
            }
            let _ = write!(expr, "{arrow}'{key}'");
            value_type = if arrow == "->>" {
                "text".into()
            } else {
                "jsonb".into()
            };
            path = next;
        }
        Ok((expr, value_type))
    }

    /// One `column` + `op.value` condition.
    fn condition(&mut self, column: &str, spec: &str) -> Result<String, GatewayError> {
        let (negated, spec) = match spec.strip_prefix("not.") {
            Some(rest) => (true, rest),
            None => (false, spec),
        };
        let (op, value) = spec
            .split_once('.')
            .ok_or_else(|| bad(format!("invalid filter {spec}")))?;
        let (lhs, ty) = self.operand(column)?;
        let sql = match op {
            "eq" | "neq" | "gt" | "gte" | "lt" | "lte" => {
                let sql_op = match op {
                    "eq" => "=",
                    "neq" => "<>",
                    "gt" => ">",
                    "gte" => ">=",
                    "lt" => "<",
                    _ => "<=",
                };
                let n = self.push(Param::Text(value.to_owned()));
                format!("{lhs} {sql_op} ${n}::{ty}")
            }
            "like" | "ilike" => {
                let n = self.push(Param::Text(value.replace('*', "%")));
                format!("{lhs}::text {op} ${n}")
            }
            "in" => {
                let items = parse_list(value)?;
                let n = self.push(Param::List(items));
                format!("{lhs} = any(${n}::text[]::{ty}[])")
            }
            "is" => {
                let keyword = match value {
                    "null" => "null",
                    "not_null" => "not null",
                    "true" => "true",
                    "false" => "false",
                    "unknown" => "unknown",
                    _ => return Err(bad(format!("invalid is value {value}"))),
                };
                format!("{lhs} is {keyword}")
            }
            _ => return Err(bad(format!("unsupported operator {op}"))),
        };
        Ok(if negated { format!("not ({sql})") } else { sql })
    }

    /// `or`/`and` group: `(a.eq.1,b.is.null,and(c.gt.2,d.lt.3))`.
    fn group(&mut self, joiner: &str, raw: &str, depth: u8) -> Result<String, GatewayError> {
        if depth > 4 {
            return Err(bad("logic tree too deep"));
        }
        let inner = raw
            .strip_prefix('(')
            .and_then(|rest| rest.strip_suffix(')'))
            .ok_or_else(|| bad(format!("invalid logic tree {raw}")))?;
        let mut parts = Vec::new();
        for item in split_top_level(inner)? {
            let (negated, item) = match item.strip_prefix("not.") {
                Some(rest) => (true, rest),
                None => (false, item.as_str()),
            };
            let sql = if let Some(rest) = item.strip_prefix("or(") {
                self.group("or", &format!("({rest}"), depth + 1)?
            } else if let Some(rest) = item.strip_prefix("and(") {
                self.group("and", &format!("({rest}"), depth + 1)?
            } else {
                let (column, spec) = item
                    .split_once('.')
                    .ok_or_else(|| bad(format!("invalid filter {item}")))?;
                self.condition(column, spec)?
            };
            parts.push(if negated { format!("not ({sql})") } else { sql });
        }
        if parts.is_empty() {
            return Err(bad("empty logic tree"));
        }
        Ok(format!("({})", parts.join(&format!(" {joiner} "))))
    }
}

/// Splits on commas outside parentheses and double quotes.
fn split_top_level(input: &str) -> Result<Vec<String>, GatewayError> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut depth = 0_i32;
    let mut quoted = false;
    let mut chars = input.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' if quoted => {
                current.push(c);
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            }
            '"' => {
                quoted = !quoted;
                current.push(c);
            }
            '(' if !quoted => {
                depth += 1;
                current.push(c);
            }
            ')' if !quoted => {
                depth -= 1;
                if depth < 0 {
                    return Err(bad("unbalanced parentheses"));
                }
                current.push(c);
            }
            ',' if !quoted && depth == 0 => parts.push(std::mem::take(&mut current)),
            _ => current.push(c),
        }
    }
    if quoted || depth != 0 {
        return Err(bad("unbalanced quotes or parentheses"));
    }
    if !current.is_empty() {
        parts.push(current);
    }
    Ok(parts)
}

/// `(a,"b,c",d)` -> `["a", "b,c", "d"]`.
fn parse_list(value: &str) -> Result<Vec<String>, GatewayError> {
    let inner = value
        .strip_prefix('(')
        .and_then(|rest| rest.strip_suffix(')'))
        .ok_or_else(|| bad(format!("invalid list {value}")))?;
    split_top_level(inner)?
        .into_iter()
        .map(|item| {
            let item = item.trim().to_owned();
            match item
                .strip_prefix('"')
                .and_then(|rest| rest.strip_suffix('"'))
            {
                Some(quoted) => Ok(quoted.replace("\\\"", "\"").replace("\\\\", "\\")),
                None => Ok(item),
            }
        })
        .collect()
}

pub fn parse(
    pairs: &[(String, String)],
    columns: &HashMap<String, String>,
) -> Result<TableQuery, GatewayError> {
    let mut builder = Builder {
        columns,
        params: Vec::new(),
    };
    let mut query = TableQuery {
        limit: MAX_ROWS,
        ..TableQuery::default()
    };
    let mut conditions = Vec::new();
    let mut select = None;
    let mut order = None;
    for (key, value) in pairs {
        match key.as_str() {
            "select" => select = Some(value.as_str()),
            "order" => order = Some(value.as_str()),
            "limit" => {
                let limit: u64 = value.parse().map_err(|_| bad("invalid limit"))?;
                query.limit = limit.min(MAX_ROWS);
            }
            "offset" => query.offset = value.parse().map_err(|_| bad("invalid offset"))?,
            "or" | "and" => conditions.push(builder.group(key, value, 0)?),
            "not.or" | "not.and" => {
                let joiner = key.trim_start_matches("not.");
                conditions.push(format!("not {}", builder.group(joiner, value, 0)?));
            }
            "columns" | "on_conflict" => return Err(bad("writes are not supported")),
            column => conditions.push(builder.condition(column, value)?),
        }
    }

    let mut select_items = Vec::new();
    for item in select
        .unwrap_or("*")
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
    {
        if item == "*" {
            select_items.push("*".to_owned());
            continue;
        }
        if item.contains('(') || item.contains("::") || item.contains("->") {
            return Err(bad(format!("unsupported select item {item}")));
        }
        let (alias, column) = match item.split_once(':') {
            Some((alias, column)) => (alias, column),
            None => (item, item),
        };
        if !columns.contains_key(column) {
            return Err(unknown_column(column));
        }
        if !is_plain_key(alias) {
            return Err(bad(format!("invalid alias {alias}")));
        }
        select_items.push(if alias == column {
            quote_ident(column)
        } else {
            format!("{} as {}", quote_ident(column), quote_ident(alias))
        });
    }
    if select_items.is_empty() {
        select_items.push("*".to_owned());
    }
    query.sql_select = select_items.join(", ");

    if let Some(order) = order {
        let mut terms = Vec::new();
        for term in order.split(',').filter(|term| !term.is_empty()) {
            let mut pieces = term.split('.');
            let column = pieces.next().unwrap_or("");
            if !columns.contains_key(column) {
                return Err(unknown_column(column));
            }
            let mut sql = quote_ident(column);
            for modifier in pieces {
                sql.push_str(match modifier {
                    "asc" => " asc",
                    "desc" => " desc",
                    "nullsfirst" => " nulls first",
                    "nullslast" => " nulls last",
                    _ => return Err(bad(format!("invalid order modifier {modifier}"))),
                });
            }
            terms.push(sql);
        }
        query.sql_order = terms.join(", ");
    }

    query.sql_where = conditions.join(" and ");
    query.params = builder.params;
    Ok(query)
}

impl TableQuery {
    pub fn rows_sql(&self, table: &str) -> String {
        let mut sql = format!(
            "select {} from public.{}",
            self.sql_select,
            quote_ident(table)
        );
        if !self.sql_where.is_empty() {
            let _ = write!(sql, " where {}", self.sql_where);
        }
        if !self.sql_order.is_empty() {
            let _ = write!(sql, " order by {}", self.sql_order);
        }
        let _ = write!(sql, " limit {} offset {}", self.limit, self.offset);
        format!("select coalesce(json_agg(_t), '[]'::json)::text, count(*) from ({sql}) as _t")
    }

    pub fn count_sql(&self, table: &str) -> String {
        let mut sql = format!("select count(*) from public.{}", quote_ident(table));
        if !self.sql_where.is_empty() {
            let _ = write!(sql, " where {}", self.sql_where);
        }
        sql
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn columns() -> HashMap<String, String> {
        [
            ("id", "uuid"),
            ("name", "text"),
            ("status", "public.lead_status"),
            ("connection_config", "jsonb"),
            ("deleted_at", "timestamp with time zone"),
            ("created_at", "timestamp with time zone"),
        ]
        .into_iter()
        .map(|(a, b)| (a.to_owned(), b.to_owned()))
        .collect()
    }

    fn pairs(raw: &str) -> Vec<(String, String)> {
        url::form_urlencoded::parse(raw.as_bytes())
            .into_owned()
            .collect()
    }

    #[test]
    fn builds_a_typical_list_query() {
        let q = parse(
            &pairs("select=id,name&deleted_at=is.null&status=in.(new,%22a,b%22)&name=ilike.%25ra*&order=created_at.desc.nullslast,id&limit=25&offset=50"),
            &columns(),
        )
        .unwrap();
        assert_eq!(q.sql_select, "\"id\", \"name\"");
        assert_eq!(
            q.sql_where,
            "\"deleted_at\" is null and \"status\" = any($1::text[]::public.lead_status[]) and \"name\"::text ilike $2"
        );
        assert_eq!(q.params[0], Param::List(vec!["new".into(), "a,b".into()]));
        assert_eq!(q.params[1], Param::Text("%ra%".into()));
        assert_eq!(q.sql_order, "\"created_at\" desc nulls last, \"id\"");
        assert_eq!((q.limit, q.offset), (25, 50));
    }

    #[test]
    fn handles_json_paths_not_and_or() {
        let q = parse(
            &pairs("connection_config->>ingest_mode=eq.email&id=not.eq.x&or=(name.is.null,and(status.eq.new,name.not.like.a*))"),
            &columns(),
        )
        .unwrap();
        assert_eq!(
            q.sql_where,
            "\"connection_config\"->>'ingest_mode' = $1::text and not (\"id\" = $2::uuid) and \
             (\"name\" is null or (\"status\" = $3::public.lead_status and not (\"name\"::text like $4)))"
        );
    }

    #[test]
    fn rejects_unknown_columns_embeds_and_injection() {
        assert_eq!(
            parse(&pairs("select=secret"), &columns()).unwrap_err().code,
            "42703"
        );
        assert!(parse(&pairs("select=id,owner(name)"), &columns()).is_err());
        assert!(parse(&pairs("id;drop=eq.1"), &columns()).is_err());
        assert!(parse(&pairs("connection_config->>a'b=eq.1"), &columns()).is_err());
        assert!(parse(&pairs("order=name.sideways"), &columns()).is_err());
        assert!(parse(&pairs("name=fts.x"), &columns()).is_err());
    }

    #[test]
    fn caps_the_limit_like_hosted() {
        assert_eq!(
            parse(&pairs("limit=5000"), &columns()).unwrap().limit,
            MAX_ROWS
        );
        assert_eq!(parse(&pairs(""), &columns()).unwrap().limit, MAX_ROWS);
    }
}
