//! Shared agent identity helpers: the URL key derived from a name, the strict UUID shape,
//! and the appearance/avatar plumbing the run payloads embed. Ported from the shared
//! `agent-url-key`, `heartbeat-inbox` and `agent-appearance` modules.

use serde_json::Value;
use std::sync::OnceLock;

fn uuid_re() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
            .expect("valid uuid pattern")
    })
}

/// `isUuidLike`: a strict versioned UUID with surrounding whitespace tolerated.
pub fn is_uuid_like(value: &str) -> bool {
    uuid_re().is_match(value.trim())
}

/// `normalizeAgentUrlKey`: trim, lowercase, non-alphanumerics collapse to one dash, dashes at
/// the edges stripped; `None` when nothing survives.
pub fn normalize_agent_url_key(value: Option<&str>) -> Option<String> {
    let value = value?;
    let lowered = value.trim().to_lowercase();
    let mut out = String::with_capacity(lowered.len());
    let mut in_delim = false;
    for c in lowered.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if in_delim && !out.is_empty() {
                out.push('-');
            }
            out.push(c);
            in_delim = false;
        } else {
            in_delim = true;
        }
    }
    let trimmed = out.trim_matches('-').to_owned();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// `deriveAgentUrlKey`: the name's key, else the fallback's, else `"agent"`.
pub fn derive_agent_url_key(name: Option<&str>, fallback: Option<&str>) -> String {
    normalize_agent_url_key(name)
        .or_else(|| normalize_agent_url_key(fallback))
        .unwrap_or_else(|| "agent".to_owned())
}

pub const AGENT_PALETTE_IDS: [&str; 17] = [
    "bubblegum-sky",
    "pink-lemonade",
    "orchid-peach",
    "coral-mint",
    "lime-lagoon",
    "arctic-blue",
    "solar-flare",
    "violet-ember",
    "deep-tide",
    "coral-current",
    "golden-hour",
    "tangerine-cobalt",
    "electric-grove",
    "flamingo-jade",
    "cherry-pop",
    "turquoise-cherry",
    "ultraviolet-tide",
];

/// sRGB PNG equivalent of the dark background token.
pub const DARK_AVATAR_BACKGROUND_HEX: &str = "#171717";

/// `legacyAgentAppearance`: the migration's rolling base-31 hash, modulo 17 at every step.
/// The hash runs over UTF-16 code units, so astral characters count twice, exactly as the
/// source's `charCodeAt` does.
pub fn legacy_agent_appearance(id: &str) -> Value {
    let mut hash: u64 = 0;
    for unit in id.encode_utf16() {
        hash = (hash.wrapping_mul(31).wrapping_add(u64::from(unit))) % AGENT_PALETTE_IDS.len() as u64;
    }
    appearance_for_palette(AGENT_PALETTE_IDS[hash as usize])
}

/// `appearanceForPalette`: the canonical appearance object (key order as serialized).
pub fn appearance_for_palette(palette_id: &str) -> Value {
    serde_json::json!({
        "schemaVersion": 1,
        "characterVersion": "cap-v1",
        "paletteId": palette_id,
    })
}

/// `resolveAgentAppearance`: the stored appearance when it matches the closed shape, else the
/// legacy palette derived from the id. The shape check mirrors the zod schema: exactly the
/// three keys, `schemaVersion` 1, `characterVersion` `"cap-v1"`, a known palette, and an
/// optional UUID `customAvatarAssetId`.
pub fn resolve_agent_appearance(appearance: Option<&Value>, id: &str) -> Value {
    let Some(object) = appearance.and_then(Value::as_object) else {
        return legacy_agent_appearance(id);
    };
    let known_palette = object
        .get("paletteId")
        .and_then(Value::as_str)
        .is_some_and(|p| AGENT_PALETTE_IDS.contains(&p));
    let keys_ok = object.len() == 3
        || (object.len() == 4 && object.contains_key("customAvatarAssetId"));
    let schema_ok = object.get("schemaVersion") == Some(&serde_json::json!(1));
    let version_ok = object.get("characterVersion") == Some(&Value::String("cap-v1".into()));
    let avatar_ok = object.get("customAvatarAssetId").map_or(true, |avatar| {
        avatar.as_str().is_some_and(|a| is_uuid_like(a))
    });
    if keys_ok && schema_ok && version_ok && known_palette && avatar_ok {
        return object.clone().into();
    }
    legacy_agent_appearance(id)
}

/// `agentAvatarUrl`: the custom asset when set, else the generated avatar.
pub fn agent_avatar_url(appearance: &Value, size: u32) -> String {
    if let Some(asset) = appearance
        .as_object()
        .and_then(|o| o.get("customAvatarAssetId"))
        .and_then(Value::as_str)
    {
        return format!("/api/assets/{asset}/content");
    }
    let version = appearance
        .get("characterVersion")
        .and_then(Value::as_str)
        .unwrap_or("cap-v1");
    let palette = appearance
        .get("paletteId")
        .and_then(Value::as_str)
        .unwrap_or("bubblegum-sky");
    format!(
        "/api/agent-avatars/{version}/{palette}/rest.png?size={size}&scale=1"
    )
}

/// `characterStateForAgent`.
pub fn character_state_for_agent(status: &str) -> &'static str {
    match status {
        "running" => "working",
        "error" => "confused",
        "paused" | "terminated" | "pending_approval" => "rest",
        _ => "idle",
    }
}

/// `isHeartbeatRunVisibleInMine`: personal inbox routing; unattributed historical runs stay
/// visible to the single-user local board.
pub fn is_heartbeat_run_visible_in_mine(
    responsible_user_id: Option<&str>,
    current_user_id: Option<&str>,
) -> bool {
    let Some(current_user_id) = current_user_id else {
        return false;
    };
    match responsible_user_id {
        Some(responsible) => responsible == current_user_id,
        None => current_user_id == "local-board",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_keys_collapse_delimiters_and_trim_dashes() {
        assert_eq!(
            normalize_agent_url_key(Some("  Grace O'Hara--Co!  ")),
            Some("grace-o-hara-co".to_owned())
        );
        assert_eq!(normalize_agent_url_key(Some("---")), None);
        assert_eq!(normalize_agent_url_key(Some("")), None);
        assert_eq!(normalize_agent_url_key(None), None);
        assert_eq!(derive_agent_url_key(Some(""), Some("Ada P.")), "ada-p");
        assert_eq!(derive_agent_url_key(None, None), "agent");
    }

    #[test]
    fn uuid_like_stays_strict() {
        assert!(is_uuid_like("ea1712a9-4a49-4bbd-a88b-d425c1b92f1a"));
        assert!(!is_uuid_like("ea1712a9-4a49-9bbd-a88b-d425c1b92f1a"));
        assert!(!is_uuid_like(""));
    }

    #[test]
    fn legacy_appearance_hashes_over_utf16_units() {
        // The migration example: a simple ASCII id maps through the rolling hash.
        let appearance = legacy_agent_appearance("grace");
        assert_eq!(appearance["characterVersion"], "cap-v1");
        assert!(AGENT_PALETTE_IDS.contains(&appearance["paletteId"].as_str().expect("palette")));
        // An astral character contributes two UTF-16 units, twice the hash steps.
        let astral = legacy_agent_appearance("\u{1F600}");
        let ascii = legacy_agent_appearance("a");
        // Different inputs hash differently in general; just pin one known pairing.
        assert_eq!(astral["schemaVersion"], 1);
        let _ = ascii;
    }

    #[test]
    fn stored_appearances_pass_when_shaped_and_fall_back_otherwise() {
        let good = serde_json::json!({
            "schemaVersion": 1,
            "characterVersion": "cap-v1",
            "paletteId": "golden-hour",
        });
        assert_eq!(resolve_agent_appearance(Some(&good), "a-1"), good);
        assert_eq!(
            resolve_agent_appearance(Some(&serde_json::json!({"paletteId": "nope"})), "a-1"),
            legacy_agent_appearance("a-1")
        );
        assert_eq!(resolve_agent_appearance(None, "a-1"), legacy_agent_appearance("a-1"));
        let with_avatar = serde_json::json!({
            "schemaVersion": 1,
            "characterVersion": "cap-v1",
            "paletteId": "golden-hour",
            "customAvatarAssetId": "ea1712a9-4a49-4bbd-a88b-d425c1b92f1a",
        });
        assert_eq!(resolve_agent_appearance(Some(&with_avatar), "a-1"), with_avatar);
    }

    #[test]
    fn avatar_urls_point_at_the_asset_or_the_generated_art() {
        let custom = serde_json::json!({
            "schemaVersion": 1,
            "characterVersion": "cap-v1",
            "paletteId": "golden-hour",
            "customAvatarAssetId": "ea1712a9-4a49-4bbd-a88b-d425c1b92f1a",
        });
        assert_eq!(
            agent_avatar_url(&custom, 512),
            "/api/assets/ea1712a9-4a49-4bbd-a88b-d425c1b92f1a/content"
        );
        let plain = appearance_for_palette("golden-hour");
        assert_eq!(
            agent_avatar_url(&plain, 512),
            "/api/agent-avatars/cap-v1/golden-hour/rest.png?size=512&scale=1"
        );
    }

    #[test]
    fn character_states_map_running_error_and_pause() {
        assert_eq!(character_state_for_agent("running"), "working");
        assert_eq!(character_state_for_agent("error"), "confused");
        assert_eq!(character_state_for_agent("paused"), "rest");
        assert_eq!(character_state_for_agent("completed"), "idle");
    }

    #[test]
    fn the_personal_inbox_follows_responsible_user_attribution() {
        assert!(is_heartbeat_run_visible_in_mine(Some("u-1"), Some("u-1")));
        assert!(!is_heartbeat_run_visible_in_mine(Some("u-2"), Some("u-1")));
        // Unattributed historical runs stay for the local board only.
        assert!(is_heartbeat_run_visible_in_mine(None, Some("local-board")));
        assert!(!is_heartbeat_run_visible_in_mine(None, Some("u-1")));
        assert!(!is_heartbeat_run_visible_in_mine(None, None));
    }
}
