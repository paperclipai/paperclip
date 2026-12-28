use crate::local_runner::LocalRunnerError;
use serde_json::Value;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use toml_edit::{value, DocumentMut, InlineTable, Item, Table};

const OPENROUTER_ATTRIBUTION_HEADERS: &[(&str, &str)] = &[
    ("HTTP-Referer", "https://paperclip.ing"),
    ("X-Title", "Paperclip"),
    ("X-OpenRouter-Title", "Paperclip"),
    ("X-OpenRouter-Categories", "cloud-agent,programming-app"),
];

// Resolve on the provider host. In particular, a Daytona path must never be
// canonicalized against the controller's filesystem.
fn execution_root(cwd: &Path) -> Result<PathBuf, LocalRunnerError> {
    let root = fs::canonicalize(cwd)
        .map_err(|_| LocalRunnerError::invalid("codex_startup_trust_root_unavailable"))?;
    // Resolve Git's indirection without running project hooks or Git commands.
    for ancestor in root.ancestors() {
        let git = ancestor.join(".git");
        if git.is_dir() {
            return Ok(ancestor.to_path_buf());
        }
        if git.is_file() {
            let pointer = fs::read_to_string(&git)
                .map_err(|_| LocalRunnerError::invalid("codex_startup_trust_git_unreadable"))?;
            let directory = pointer
                .trim()
                .strip_prefix("gitdir: ")
                .ok_or_else(|| LocalRunnerError::invalid("codex_startup_trust_git_invalid"))?;
            let directory = fs::canonicalize(ancestor.join(directory))
                .map_err(|_| LocalRunnerError::invalid("codex_startup_trust_git_unavailable"))?;
            let common_file = directory.join("commondir");
            if common_file.is_file() {
                let common = fs::read_to_string(common_file).map_err(|_| {
                    LocalRunnerError::invalid("codex_startup_trust_common_unreadable")
                })?;
                let common = fs::canonicalize(directory.join(common.trim())).map_err(|_| {
                    LocalRunnerError::invalid("codex_startup_trust_common_unavailable")
                })?;
                if common.file_name().is_some_and(|name| name == ".git") {
                    return Ok(common.parent().expect(".git has a parent").to_path_buf());
                }
            }
            return Ok(ancestor.to_path_buf());
        }
    }
    Ok(root)
}

fn validate_routed_provider_url(raw_url: &str) -> Result<(), LocalRunnerError> {
    if raw_url.is_empty() || raw_url.len() > 2048 || raw_url.chars().any(char::is_control) {
        return Err(LocalRunnerError::invalid(
            "codex_startup_trust_provider_url_invalid",
        ));
    }
    let parsed = reqwest::Url::parse(raw_url)
        .map_err(|_| LocalRunnerError::invalid("codex_startup_trust_provider_url_invalid"))?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return Err(LocalRunnerError::invalid(
            "codex_startup_trust_provider_url_invalid",
        ));
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct AuthoritativeCodexRouting {
    base_url: String,
    auth_none: bool,
    openrouter: bool,
}

fn read_auth_file_routing(
    home: &Path,
) -> Result<Option<(AuthoritativeCodexRouting, Option<String>)>, LocalRunnerError> {
    let auth_path = home.join("auth.json");
    let raw_auth = match fs::read_to_string(&auth_path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Ok(None),
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw_auth) else {
        return Ok(None);
    };
    let Some(routing_value) = parsed.get("paperclip_routing").filter(|val| !val.is_null()) else {
        return Ok(None);
    };
    let routing = routing_value
        .as_object()
        .ok_or_else(|| LocalRunnerError::invalid("codex_startup_trust_auth_routing_invalid"))?;
    let base_url = routing
        .get("base_url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|raw| !raw.is_empty())
        .ok_or_else(|| LocalRunnerError::invalid("codex_startup_trust_provider_url_invalid"))?
        .to_owned();
    validate_routed_provider_url(&base_url)?;
    let auth_none = match routing.get("auth").filter(|val| !val.is_null()) {
        None => false,
        Some(Value::String(mode)) if mode.trim() == "bearer" || mode.trim().is_empty() => false,
        Some(Value::String(mode)) if mode.trim() == "none" => true,
        Some(_) => {
            return Err(LocalRunnerError::invalid(
                "codex_startup_trust_provider_auth_invalid",
            ));
        }
    };
    let openrouter = match routing.get("openrouter").filter(|val| !val.is_null()) {
        None => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => {
            return Err(LocalRunnerError::invalid(
                "codex_startup_trust_provider_openrouter_invalid",
            ));
        }
    };
    let api_key = parsed
        .get("OPENAI_API_KEY")
        .and_then(Value::as_str)
        .filter(|key| !key.trim().is_empty() && !key.contains('\0'))
        .map(str::to_owned);
    Ok(Some((
        AuthoritativeCodexRouting {
            base_url,
            auth_none,
            openrouter,
        },
        api_key,
    )))
}

fn resolve_authoritative_codex_routing<F>(
    home: &Path,
    preconfigured_home: bool,
    env_lookup: &mut F,
) -> Result<Option<(AuthoritativeCodexRouting, Option<String>)>, LocalRunnerError>
where
    F: FnMut(&str) -> Option<String>,
{
    if let Some(from_auth_file) = read_auth_file_routing(home)? {
        return Ok(Some(from_auth_file));
    }
    if preconfigured_home {
        return Ok(None);
    }
    let Some(base_url) = env_lookup("PAPERCLIP_AI_PROVIDER_URL")
        .map(|raw| raw.trim().to_owned())
        .filter(|raw| !raw.is_empty())
    else {
        return Ok(None);
    };
    validate_routed_provider_url(&base_url)?;
    let auth_raw = env_lookup("PAPERCLIP_AI_PROVIDER_AUTH")
        .map(|raw| raw.trim().to_owned())
        .filter(|raw| !raw.is_empty());
    let auth_none = match auth_raw.as_deref() {
        None | Some("bearer") => false,
        Some("none") => true,
        Some(_) => {
            return Err(LocalRunnerError::invalid(
                "codex_startup_trust_provider_auth_invalid",
            ));
        }
    };
    let openrouter_raw = env_lookup("PAPERCLIP_AI_PROVIDER_OPENROUTER")
        .map(|raw| raw.trim().to_owned())
        .filter(|raw| !raw.is_empty());
    let openrouter = match openrouter_raw.as_deref() {
        None | Some("0") => false,
        Some("1") => true,
        Some(_) => {
            return Err(LocalRunnerError::invalid(
                "codex_startup_trust_provider_openrouter_invalid",
            ));
        }
    };
    Ok(Some((
        AuthoritativeCodexRouting {
            base_url,
            auth_none,
            openrouter,
        },
        None,
    )))
}

fn apply_routed_provider_config(
    document: &mut DocumentMut,
    routing: Option<&AuthoritativeCodexRouting>,
    preserve_for_explicit_provider_key: bool,
) -> Result<bool, LocalRunnerError> {
    if let Some(routing) = routing {
        let can_manage_provider = match document.get("model_provider") {
            None => true,
            Some(existing) => existing.as_str() == Some("paperclip"),
        };
        if !can_manage_provider {
            return Ok(false);
        }

        if document.get("cli_auth_credentials_store").is_none() {
            document["cli_auth_credentials_store"] = value("file");
        }
        document["model_provider"] = value("paperclip");

        if let Some(existing_providers) = document.get("model_providers") {
            let providers = existing_providers.as_table_like().ok_or_else(|| {
                LocalRunnerError::invalid("codex_startup_trust_invalid_model_providers")
            })?;
            if providers
                .get("paperclip")
                .is_some_and(|entry| entry.as_table_like().is_none())
            {
                return Err(LocalRunnerError::invalid(
                    "codex_startup_trust_invalid_model_provider",
                ));
            }
        } else {
            let mut providers = Table::new();
            providers.set_implicit(true);
            document["model_providers"] = Item::Table(providers);
        }

        if document["model_providers"].get("paperclip").is_none() {
            document["model_providers"]["paperclip"] = Item::Table(Table::new());
        }
        let paperclip = document["model_providers"]["paperclip"]
            .as_table_like_mut()
            .ok_or_else(|| {
                LocalRunnerError::invalid("codex_startup_trust_invalid_model_provider")
            })?;
        paperclip.insert("name", value("Paperclip connection"));
        paperclip.insert("base_url", value(routing.base_url.as_str()));
        paperclip.insert("wire_api", value("responses"));
        paperclip.insert("requires_openai_auth", value(false));
        if routing.auth_none {
            paperclip.remove("env_key");
        } else {
            paperclip.insert("env_key", value("PAPERCLIP_AI_PROVIDER_KEY"));
        }
        if routing.openrouter {
            let mut headers = InlineTable::new();
            for &(header_key, header_val) in OPENROUTER_ATTRIBUTION_HEADERS {
                headers.insert(header_key, header_val.into());
            }
            paperclip.insert("http_headers", value(headers));
        } else {
            paperclip.remove("http_headers");
        }
        return Ok(true);
    }

    // If a persistent home switches from a Paperclip-routed connection (bearer or auth=none)
    // back to a direct OpenAI credential, remove the stale routed `paperclip` provider entry.
    let paperclip_entry = document
        .get("model_providers")
        .and_then(|mp| mp.get("paperclip"));
    let has_managed_paperclip_table = paperclip_entry.is_some_and(|entry| {
        entry.get("env_key").and_then(|item| item.as_str()) == Some("PAPERCLIP_AI_PROVIDER_KEY")
            || entry.get("name").and_then(|item| item.as_str()) == Some("Paperclip connection")
    });
    if !preserve_for_explicit_provider_key && has_managed_paperclip_table {
        let mut changed = false;
        if document
            .get("model_provider")
            .and_then(|item| item.as_str())
            == Some("paperclip")
        {
            document.remove("model_provider");
            changed = true;
        }
        let remove_parent = if let Some(providers) = document
            .get_mut("model_providers")
            .and_then(|item| item.as_table_like_mut())
        {
            if providers.remove("paperclip").is_some() {
                changed = true;
            }
            providers.is_empty()
        } else {
            false
        };
        if remove_parent {
            document.remove("model_providers");
        }
        return Ok(changed);
    }
    Ok(false)
}

fn atomic_write_codex_config(
    home: &Path,
    path: &Path,
    document: &DocumentMut,
) -> Result<(), LocalRunnerError> {
    let temporary = home.join(format!("config.toml.{}.tmp", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options
            .open(&temporary)
            .map_err(|_| LocalRunnerError::invalid("codex_startup_trust_write_failed"))?;
        file.write_all(document.to_string().as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| LocalRunnerError::invalid("codex_startup_trust_write_failed"))?;
        fs::rename(&temporary, path)
            .map_err(|_| LocalRunnerError::invalid("codex_startup_trust_commit_failed"))
    })();
    let _ = fs::remove_file(temporary);
    result
}

pub(crate) fn reconcile_codex_routed_provider_home<F>(
    home: &Path,
    preconfigured_home: bool,
    mut env_lookup: F,
) -> Result<(), LocalRunnerError>
where
    F: FnMut(&str) -> Option<String>,
{
    if !home.is_absolute() {
        return Err(LocalRunnerError::invalid(
            "codex_startup_trust_requires_absolute_paths",
        ));
    }
    let routing = resolve_authoritative_codex_routing(home, preconfigured_home, &mut env_lookup)?
        .map(|(resolved, _)| resolved);
    let preserve_for_explicit_provider_key = !preconfigured_home
        && env_lookup("PAPERCLIP_AI_PROVIDER_KEY").is_some_and(|raw| !raw.trim().is_empty());
    let path = home.join("config.toml");
    let existing = match fs::read_to_string(&path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if routing.is_none() {
                return Ok(());
            }
            fs::create_dir_all(home)
                .map_err(|_| LocalRunnerError::invalid("codex_startup_trust_home_unavailable"))?;
            String::new()
        }
        Err(_) => {
            return Err(LocalRunnerError::invalid(
                "codex_startup_trust_config_unreadable",
            ))
        }
    };
    let mut document = existing
        .parse::<DocumentMut>()
        .map_err(|_| LocalRunnerError::invalid("codex_startup_trust_config_invalid"))?;
    let changed = apply_routed_provider_config(
        &mut document,
        routing.as_ref(),
        preserve_for_explicit_provider_key,
    )?;
    if !changed {
        return Ok(());
    }
    atomic_write_codex_config(home, &path, &document)
}

pub(crate) fn resolve_codex_routed_provider_key_override<F>(
    home: &Path,
    preconfigured_home: bool,
    mut env_lookup: F,
) -> Result<Option<String>, LocalRunnerError>
where
    F: FnMut(&str) -> Option<String>,
{
    let Some((routing, auth_file_key)) =
        resolve_authoritative_codex_routing(home, preconfigured_home, &mut env_lookup)?
    else {
        return Ok(None);
    };
    if routing.auth_none {
        return Ok(None);
    }
    if !preconfigured_home
        && env_lookup("PAPERCLIP_AI_PROVIDER_KEY").is_some_and(|raw| !raw.is_empty())
    {
        return Ok(None);
    }
    if let Some(key) = auth_file_key {
        return Ok(Some(key));
    }
    let auth_path = home.join("auth.json");
    let raw_auth = fs::read_to_string(&auth_path)
        .map_err(|_| LocalRunnerError::invalid("codex_routed_provider_auth_file_unavailable"))?;
    let parsed: Value = serde_json::from_str(&raw_auth)
        .map_err(|_| LocalRunnerError::invalid("codex_routed_provider_auth_file_invalid"))?;
    let key = parsed
        .get("OPENAI_API_KEY")
        .and_then(Value::as_str)
        .filter(|key| !key.trim().is_empty() && !key.contains('\0'))
        .ok_or_else(|| LocalRunnerError::invalid("codex_routed_provider_key_unavailable"))?;
    Ok(Some(key.to_owned()))
}

pub(crate) fn prepare_codex_startup_home<F>(
    home: &Path,
    cwd: &Path,
    mut env_lookup: F,
) -> Result<(), LocalRunnerError>
where
    F: FnMut(&str) -> Option<String>,
{
    if !home.is_absolute() || !cwd.is_absolute() {
        return Err(LocalRunnerError::invalid(
            "codex_startup_trust_requires_absolute_paths",
        ));
    }
    let root = execution_root(cwd)?;
    let routing = resolve_authoritative_codex_routing(home, false, &mut env_lookup)?
        .map(|(resolved, _)| resolved);
    let preserve_for_explicit_provider_key =
        env_lookup("PAPERCLIP_AI_PROVIDER_KEY").is_some_and(|raw| !raw.trim().is_empty());
    fs::create_dir_all(home)
        .map_err(|_| LocalRunnerError::invalid("codex_startup_trust_home_unavailable"))?;
    let path = home.join("config.toml");
    let existing = match fs::read_to_string(&path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(_) => {
            return Err(LocalRunnerError::invalid(
                "codex_startup_trust_config_unreadable",
            ))
        }
    };
    let mut document = existing
        .parse::<DocumentMut>()
        .map_err(|_| LocalRunnerError::invalid("codex_startup_trust_config_invalid"))?;
    let root_key = root
        .to_str()
        .ok_or_else(|| LocalRunnerError::invalid("codex_startup_trust_non_utf8_root"))?;
    if let Some(projects) = document.get("projects") {
        let projects = projects
            .as_table_like()
            .ok_or_else(|| LocalRunnerError::invalid("codex_startup_trust_invalid_projects"))?;
        if projects
            .get(root_key)
            .is_some_and(|project| project.as_table_like().is_none())
        {
            return Err(LocalRunnerError::invalid(
                "codex_startup_trust_invalid_project",
            ));
        }
    }
    document["projects"][root_key]["trust_level"] = value("trusted");
    apply_routed_provider_config(
        &mut document,
        routing.as_ref(),
        preserve_for_explicit_provider_key,
    )?;
    atomic_write_codex_config(home, &path, &document)
}

#[cfg(test)]
pub(crate) fn trust_startup_root(home: &Path, cwd: &Path) -> Result<(), LocalRunnerError> {
    prepare_codex_startup_home(home, cwd, |key| std::env::var(key).ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_invalid_project_tables_without_overwriting_configuration() {
        let temp = std::env::temp_dir().join(format!("codex-trust-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&temp).unwrap();
        let original = "projects = false\n";
        fs::write(temp.join("config.toml"), original).unwrap();
        assert!(trust_startup_root(&temp, &temp).is_err());
        assert_eq!(
            fs::read_to_string(temp.join("config.toml")).unwrap(),
            original
        );
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn trusts_non_git_and_worktree_roots_without_replacing_configuration() {
        let temp = std::env::temp_dir().join(format!("codex-trust-{}", uuid::Uuid::new_v4()));
        let root = temp.join("project");
        let home = temp.join("home");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&home).unwrap();
        fs::write(home.join("config.toml"), "model = 'test'\n# retain this comment\n[mcp_servers.test]\nurl = 'http://localhost/example'\n").unwrap();
        trust_startup_root(&home, &root).unwrap();
        trust_startup_root(&home, &root).unwrap();
        let config = fs::read_to_string(home.join("config.toml")).unwrap();
        assert!(config.contains("# retain this comment"));
        let parsed = config.parse::<DocumentMut>().unwrap();
        assert_eq!(parsed["model"].as_str(), Some("test"));
        assert_eq!(
            parsed["projects"][fs::canonicalize(&root).unwrap().to_str().unwrap()]["trust_level"]
                .as_str(),
            Some("trusted")
        );
        let git = root.join(".git");
        let metadata = git.join("worktrees/branch");
        fs::create_dir_all(&metadata).unwrap();
        let branch = temp.join("branch");
        fs::create_dir_all(&branch).unwrap();
        fs::write(
            branch.join(".git"),
            format!("gitdir: {}", metadata.display()),
        )
        .unwrap();
        fs::write(metadata.join("commondir"), "../..").unwrap();
        assert_eq!(
            execution_root(&branch).unwrap(),
            fs::canonicalize(&root).unwrap()
        );
        trust_startup_root(&home, &branch).unwrap();
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn materializes_and_refreshes_routed_paperclip_provider_in_codex_home() {
        let temp = std::env::temp_dir().join(format!("codex-routed-{}", uuid::Uuid::new_v4()));
        let root = temp.join("project");
        let home = temp.join("home");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&home).unwrap();
        fs::write(
            home.join("config.toml"),
            "# retain comment\n[mcp_servers.test]\nurl = 'http://localhost/example'\n",
        )
        .unwrap();

        let env_map = std::collections::BTreeMap::from([(
            "PAPERCLIP_AI_PROVIDER_URL",
            "https://stack.example.test/api/mcp/foundry-inference/run-1/openai/v1",
        )]);
        prepare_codex_startup_home(&home, &root, |key| {
            env_map.get(key).map(|v| (*v).to_owned())
        })
        .unwrap();

        let raw = fs::read_to_string(home.join("config.toml")).unwrap();
        assert!(raw.contains("# retain comment"));
        let parsed = raw.parse::<DocumentMut>().unwrap();
        assert_eq!(parsed["cli_auth_credentials_store"].as_str(), Some("file"));
        assert_eq!(parsed["model_provider"].as_str(), Some("paperclip"));
        assert_eq!(
            parsed["model_providers"]["paperclip"]["base_url"].as_str(),
            Some("https://stack.example.test/api/mcp/foundry-inference/run-1/openai/v1")
        );
        assert_eq!(
            parsed["model_providers"]["paperclip"]["wire_api"].as_str(),
            Some("responses")
        );
        assert_eq!(
            parsed["model_providers"]["paperclip"]["requires_openai_auth"].as_bool(),
            Some(false)
        );
        assert_eq!(
            parsed["model_providers"]["paperclip"]["env_key"].as_str(),
            Some("PAPERCLIP_AI_PROVIDER_KEY")
        );
        assert!(parsed["model_providers"]["paperclip"]
            .get("http_headers")
            .is_none());
        assert_eq!(
            parsed["mcp_servers"]["test"]["url"].as_str(),
            Some("http://localhost/example")
        );

        // Next run on a persistent Paperclip Computer VM gets a fresh per-run proxy URL
        // or OpenRouter attribution / auth=none flags and refreshes cleanly.
        let openrouter_env = std::collections::BTreeMap::from([
            ("PAPERCLIP_AI_PROVIDER_URL", "https://openrouter.ai/api/v1"),
            ("PAPERCLIP_AI_PROVIDER_OPENROUTER", "1"),
        ]);
        prepare_codex_startup_home(&home, &root, |key| {
            openrouter_env.get(key).map(|v| (*v).to_owned())
        })
        .unwrap();
        let parsed_or = fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        assert_eq!(
            parsed_or["model_providers"]["paperclip"]["base_url"].as_str(),
            Some("https://openrouter.ai/api/v1")
        );
        assert_eq!(
            parsed_or["model_providers"]["paperclip"]["http_headers"]["HTTP-Referer"].as_str(),
            Some("https://paperclip.ing")
        );

        let no_auth_env = std::collections::BTreeMap::from([
            ("PAPERCLIP_AI_PROVIDER_URL", "http://127.0.0.1:11434/v1"),
            ("PAPERCLIP_AI_PROVIDER_AUTH", "none"),
        ]);
        prepare_codex_startup_home(&home, &root, |key| {
            no_auth_env.get(key).map(|v| (*v).to_owned())
        })
        .unwrap();
        let parsed_no_auth = fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        assert_eq!(
            parsed_no_auth["model_providers"]["paperclip"]["base_url"].as_str(),
            Some("http://127.0.0.1:11434/v1")
        );
        assert!(parsed_no_auth["model_providers"]["paperclip"]
            .get("env_key")
            .is_none());
        assert!(parsed_no_auth["model_providers"]["paperclip"]
            .get("http_headers")
            .is_none());

        // Invalid URL is rejected without corrupting config.toml.
        let before_invalid = fs::read_to_string(home.join("config.toml")).unwrap();
        let invalid_env =
            std::collections::BTreeMap::from([("PAPERCLIP_AI_PROVIDER_URL", "file:///etc/passwd")]);
        assert!(prepare_codex_startup_home(&home, &root, |key| {
            invalid_env.get(key).map(|v| (*v).to_owned())
        })
        .is_err());
        assert_eq!(
            fs::read_to_string(home.join("config.toml")).unwrap(),
            before_invalid
        );

        // Switching directly from an auth=none route back to direct OpenAI must also clear
        // the managed `paperclip` provider entry rather than leaving the old endpoint selected.
        prepare_codex_startup_home(&home, &root, |_| None).unwrap();
        let parsed_after_no_auth = fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        assert!(parsed_after_no_auth.get("model_provider").is_none());
        assert!(parsed_after_no_auth.get("model_providers").is_none());

        // Re-apply bearer routed config, then verify switching to an unrouted direct OpenAI
        // account removes stale Paperclip-routed provider wiring from a persistent home.
        prepare_codex_startup_home(&home, &root, |key| {
            env_map.get(key).map(|v| (*v).to_owned())
        })
        .unwrap();
        prepare_codex_startup_home(&home, &root, |_| None).unwrap();
        let parsed_direct = fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        assert!(parsed_direct.get("model_provider").is_none());
        assert!(parsed_direct.get("model_providers").is_none());
        assert_eq!(
            parsed_direct["mcp_servers"]["test"]["url"].as_str(),
            Some("http://localhost/example")
        );

        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn reconciles_preconfigured_home_strictly_from_auth_file_routing() {
        let temp =
            std::env::temp_dir().join(format!("codex-preconfigured-{}", uuid::Uuid::new_v4()));
        let home = temp.join("codex-home");
        fs::create_dir_all(&home).unwrap();

        let seeded = "cli_auth_credentials_store = \"file\"\n[features]\nshell_snapshot = false\n";
        fs::write(home.join("config.toml"), seeded).unwrap();
        fs::write(home.join("auth.json"), r#"{"OPENAI_API_KEY":"sk-direct"}"#).unwrap();

        // In preconfigured mode, ambient PAPERCLIP_AI_PROVIDER_URL must be ignored and
        // config.toml must remain byte-for-byte untouched when no managed entry exists.
        let ambient_env = std::collections::BTreeMap::from([(
            "PAPERCLIP_AI_PROVIDER_URL",
            "https://ambient-hijack.example/v1",
        )]);
        reconcile_codex_routed_provider_home(&home, true, |key| {
            ambient_env.get(key).map(|v| (*v).to_owned())
        })
        .unwrap();
        assert_eq!(
            fs::read_to_string(home.join("config.toml")).unwrap(),
            seeded
        );
        assert_eq!(
            resolve_codex_routed_provider_key_override(&home, true, |key| {
                ambient_env.get(key).map(|v| (*v).to_owned())
            })
            .unwrap(),
            None
        );

        // Run 1: controller-staged auth.json carries paperclip_routing (p1 + proxy-jwt-1).
        fs::write(
            home.join("auth.json"),
            r#"{"OPENAI_API_KEY":"proxy-jwt-1","paperclip_routing":{"base_url":"https://tenant.example/api/mcp/foundry-inference/p1/openai/v1","auth":"bearer","openrouter":false}}"#,
        )
        .unwrap();
        reconcile_codex_routed_provider_home(&home, true, |_| None).unwrap();
        let parsed_p1 = fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        assert_eq!(parsed_p1["model_provider"].as_str(), Some("paperclip"));
        assert_eq!(
            parsed_p1["model_providers"]["paperclip"]["base_url"].as_str(),
            Some("https://tenant.example/api/mcp/foundry-inference/p1/openai/v1")
        );
        assert_eq!(
            parsed_p1["model_providers"]["paperclip"]["env_key"].as_str(),
            Some("PAPERCLIP_AI_PROVIDER_KEY")
        );
        assert_eq!(
            parsed_p1["features"]["shell_snapshot"].as_bool(),
            Some(false)
        );
        assert!(parsed_p1.get("projects").is_none());
        assert_eq!(
            resolve_codex_routed_provider_key_override(&home, true, |_| None).unwrap(),
            Some("proxy-jwt-1".to_owned())
        );

        // Run 2: OpenRouter + rotating URL/key updates base_url and adds OpenRouter headers;
        // auth=none removes env_key and suppresses key hydration.
        fs::write(
            home.join("auth.json"),
            r#"{"OPENAI_API_KEY":"or-key-2","paperclip_routing":{"base_url":"https://openrouter.ai/api/v1","auth":"bearer","openrouter":true}}"#,
        )
        .unwrap();
        reconcile_codex_routed_provider_home(&home, true, |_| None).unwrap();
        let parsed_or = fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        assert_eq!(
            parsed_or["model_providers"]["paperclip"]["base_url"].as_str(),
            Some("https://openrouter.ai/api/v1")
        );
        assert_eq!(
            parsed_or["model_providers"]["paperclip"]["http_headers"]["HTTP-Referer"].as_str(),
            Some("https://paperclip.ing")
        );
        assert_eq!(
            resolve_codex_routed_provider_key_override(&home, true, |_| None).unwrap(),
            Some("or-key-2".to_owned())
        );

        fs::write(
            home.join("auth.json"),
            r#"{"OPENAI_API_KEY":"paperclip-no-auth","paperclip_routing":{"base_url":"http://127.0.0.1:11434/v1","auth":"none","openrouter":false}}"#,
        )
        .unwrap();
        reconcile_codex_routed_provider_home(&home, true, |_| None).unwrap();
        let parsed_none = fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        assert!(parsed_none["model_providers"]["paperclip"]
            .get("env_key")
            .is_none());
        assert!(parsed_none["model_providers"]["paperclip"]
            .get("http_headers")
            .is_none());
        assert_eq!(
            resolve_codex_routed_provider_key_override(&home, true, |_| None).unwrap(),
            None
        );

        // Invalid base_url in auth.json fails closed without corrupting config.toml.
        let before_invalid = fs::read_to_string(home.join("config.toml")).unwrap();
        fs::write(
            home.join("auth.json"),
            r#"{"OPENAI_API_KEY":"bad","paperclip_routing":{"base_url":"file:///etc/passwd","auth":"bearer","openrouter":false}}"#,
        )
        .unwrap();
        assert!(reconcile_codex_routed_provider_home(&home, true, |_| None).is_err());
        assert_eq!(
            fs::read_to_string(home.join("config.toml")).unwrap(),
            before_invalid
        );

        // Switching back to ChatGPT subscription or plain OpenAI key removes managed paperclip provider.
        fs::write(
            home.join("auth.json"),
            r#"{"tokens":{"access_token":"tok"}}"#,
        )
        .unwrap();
        reconcile_codex_routed_provider_home(&home, true, |_| None).unwrap();
        let parsed_cleaned = fs::read_to_string(home.join("config.toml"))
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        assert!(parsed_cleaned.get("model_provider").is_none());
        assert!(parsed_cleaned.get("model_providers").is_none());
        assert_eq!(
            parsed_cleaned["features"]["shell_snapshot"].as_bool(),
            Some(false)
        );

        // User-authored custom model_provider is never overwritten or deleted.
        let custom_cfg =
            "model_provider = \"custom\"\n[model_providers.custom]\nname = \"Custom\"\nbase_url = \"https://custom.example/v1\"\n";
        fs::write(home.join("config.toml"), custom_cfg).unwrap();
        fs::write(
            home.join("auth.json"),
            r#"{"OPENAI_API_KEY":"proxy-jwt-1","paperclip_routing":{"base_url":"https://tenant.example/api/mcp/foundry-inference/p1/openai/v1","auth":"bearer","openrouter":false}}"#,
        )
        .unwrap();
        reconcile_codex_routed_provider_home(&home, true, |_| None).unwrap();
        assert_eq!(
            fs::read_to_string(home.join("config.toml")).unwrap(),
            custom_cfg
        );

        fs::remove_dir_all(temp).unwrap();
    }
}
