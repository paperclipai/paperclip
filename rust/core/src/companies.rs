//! Companies: the directory the board navigates.

use chrono::{DateTime, Datelike, TimeZone, Utc};
use serde_json::{Map, Value};
use sqlx::{PgPool, Row};

use crate::js_json::{date_or_null, number};

/// Every company with its logo and this month's spend, in the shape `GET /api/companies` returns
/// (keys in that order), and in the order the database returns the rows.
pub async fn list(db: &PgPool) -> Result<Vec<Value>, sqlx::Error> {
    let rows = sqlx::query(
        "select c.id::text as id, c.name, c.description, c.status, c.pause_reason, c.paused_at, \
                c.issue_prefix, c.issue_counter, c.budget_monthly_cents, \
                c.default_responsible_user_id, c.default_decision_owner_user_id, \
                c.budget_owner_user_id, c.require_board_approval_for_new_agents, \
                c.interaction_resolver_governance::text as interaction_resolver_governance, \
                c.feedback_data_sharing_enabled, c.feedback_data_sharing_consent_at, \
                c.feedback_data_sharing_consent_by_user_id, c.feedback_data_sharing_terms_version, \
                l.asset_id::text as logo_asset_id, c.created_at, c.updated_at \
         from companies c left join company_logos l on l.company_id = c.id",
    )
    .fetch_all(db)
    .await?;
    let ids = rows
        .iter()
        .map(|r| r.try_get::<String, _>("id"))
        .collect::<Result<Vec<_>, _>>()?;
    let spend = monthly_spend(db, &ids, Utc::now()).await?;

    rows.iter()
        .map(|r| {
            let id: String = r.try_get("id")?;
            let logo: Option<String> = r.try_get("logo_asset_id")?;
            let governance: String = r.try_get("interaction_resolver_governance")?;
            let mut company = Map::new();
            let text = |col: &str| -> Result<Value, sqlx::Error> {
                Ok(r.try_get::<Option<String>, _>(col)?
                    .map_or(Value::Null, Value::String))
            };
            let date = |col: &str| -> Result<Value, sqlx::Error> {
                Ok(date_or_null(r.try_get::<Option<DateTime<Utc>>, _>(col)?))
            };
            company.insert("id".into(), Value::String(id.clone()));
            company.insert("name".into(), text("name")?);
            company.insert("description".into(), text("description")?);
            company.insert("status".into(), text("status")?);
            company.insert("pauseReason".into(), text("pause_reason")?);
            company.insert("pausedAt".into(), date("paused_at")?);
            company.insert("issuePrefix".into(), text("issue_prefix")?);
            company.insert("issueCounter".into(), int(r.try_get("issue_counter")?));
            company.insert(
                "budgetMonthlyCents".into(),
                int(r.try_get("budget_monthly_cents")?),
            );
            company.insert(
                "spentMonthlyCents".into(),
                number(
                    spend
                        .iter()
                        .find(|(c, _)| *c == id)
                        .map_or(0.0, |(_, s)| *s),
                ),
            );
            company.insert(
                "defaultResponsibleUserId".into(),
                text("default_responsible_user_id")?,
            );
            company.insert(
                "defaultDecisionOwnerUserId".into(),
                text("default_decision_owner_user_id")?,
            );
            company.insert("budgetOwnerUserId".into(), text("budget_owner_user_id")?);
            company.insert(
                "requireBoardApprovalForNewAgents".into(),
                Value::Bool(r.try_get("require_board_approval_for_new_agents")?),
            );
            company.insert(
                "interactionResolverGovernance".into(),
                serde_json::from_str(&governance).map_err(|e| sqlx::Error::Decode(Box::new(e)))?,
            );
            company.insert(
                "feedbackDataSharingEnabled".into(),
                Value::Bool(r.try_get("feedback_data_sharing_enabled")?),
            );
            company.insert(
                "feedbackDataSharingConsentAt".into(),
                date("feedback_data_sharing_consent_at")?,
            );
            company.insert(
                "feedbackDataSharingConsentByUserId".into(),
                text("feedback_data_sharing_consent_by_user_id")?,
            );
            company.insert(
                "feedbackDataSharingTermsVersion".into(),
                text("feedback_data_sharing_terms_version")?,
            );
            company.insert(
                "logoAssetId".into(),
                logo.clone().map_or(Value::Null, Value::String),
            );
            company.insert("createdAt".into(), date("created_at")?);
            company.insert("updatedAt".into(), date("updated_at")?);
            company.insert(
                "logoUrl".into(),
                logo.map_or(Value::Null, |asset| {
                    Value::String(format!("/api/assets/{asset}/content"))
                }),
            );
            Ok(Value::Object(company))
        })
        .collect()
}

fn int(n: i32) -> Value {
    Value::Number(n.into())
}

/// The current UTC calendar month, `[start, end)`.
pub fn month_window(now: DateTime<Utc>) -> (DateTime<Utc>, DateTime<Utc>) {
    let (year, month) = (now.year(), now.month());
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let first = |y, m| {
        Utc.with_ymd_and_hms(y, m, 1, 0, 0, 0)
            .single()
            .unwrap_or(now)
    };
    (first(year, month), first(next_year, next_month))
}

/// This month's spend per company, summed from its cost events (companies with none are absent).
async fn monthly_spend(
    db: &PgPool,
    company_ids: &[String],
    now: DateTime<Utc>,
) -> Result<Vec<(String, f64)>, sqlx::Error> {
    if company_ids.is_empty() {
        return Ok(Vec::new());
    }
    let (start, end) = month_window(now);
    let rows = sqlx::query(
        "select company_id::text as company_id, \
                coalesce(sum(cost_cents), 0)::double precision as spent \
         from cost_events \
         where company_id::text = any($1) and occurred_at >= $2 and occurred_at < $3 \
         group by company_id",
    )
    .bind(company_ids)
    .bind(start)
    .bind(end)
    .fetch_all(db)
    .await?;
    rows.iter()
        .map(|r| Ok((r.try_get("company_id")?, r.try_get("spent")?)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn month_window_spans_the_utc_month() {
        let at = |y, m, d| {
            Utc.with_ymd_and_hms(y, m, d, 13, 0, 0)
                .single()
                .expect("a date")
        };
        assert_eq!(
            month_window(at(2026, 12, 5)),
            (
                at(2026, 12, 1) - chrono::Duration::hours(13),
                at(2027, 1, 1) - chrono::Duration::hours(13)
            )
        );
        assert_eq!(
            month_window(at(2026, 2, 28)).1,
            at(2026, 3, 1) - chrono::Duration::hours(13)
        );
    }
}
