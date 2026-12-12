//! Kimi Code stores provider IDs, model aliases and upstream model IDs separately.
use super::{Connection, Edit};
use indexmap::IndexMap;
use toml_edit::{table, value, DocumentMut, Item, Table, TableLike};

const INVALID: &str = "无法安全解析 Kimi Code 配置，请检查 config.toml 中的供应商和模型表。";
const LOCKED: &str = "请在 Kimi Code 中管理官方账号或使用特殊凭据的供应商。";

fn supported(kind: &str) -> bool {
    matches!(
        kind,
        "openai" | "openai_responses" | "anthropic" | "kimi" | "google-genai" | "vertexai"
    )
}

fn reserved(id: &str) -> bool {
    id.starts_with("managed:") || id.starts_with("kimi-code-ccs-")
}

fn parse(files: &[String]) -> Result<DocumentMut, String> {
    let mut doc = files
        .first()
        .ok_or(INVALID)?
        .parse::<DocumentMut>()
        .map_err(|_| INVALID)?;
    for section in ["providers", "models"] {
        let Some(item) = doc.get_mut(section) else {
            continue;
        };
        if item.as_inline_table().is_some_and(|t| t.is_empty()) {
            *item = table();
        }
        let entries = item.as_table().ok_or(INVALID)?;
        if entries
            .iter()
            .any(|(key, entry)| key.trim().is_empty() || entry.as_table_like().is_none())
        {
            return Err(INVALID.into());
        }
    }
    Ok(doc)
}

fn field<'a>(item: &'a Item, key: &str) -> &'a str {
    item.get(key).and_then(Item::as_str).unwrap_or_default()
}

fn entries<'a>(doc: &'a DocumentMut, section: &str) -> impl Iterator<Item = (&'a str, &'a Item)> {
    doc.get(section)
        .and_then(Item::as_table)
        .into_iter()
        .flat_map(Table::iter)
}

fn connections(doc: &DocumentMut) -> Result<IndexMap<&str, Connection>, String> {
    let mut rows = IndexMap::new();
    for (id, provider) in entries(doc, "providers") {
        let kind = field(provider, "type");
        let key = !field(provider, "api_key").trim().is_empty();
        let external = provider.get("api_key_env").is_some()
            || provider.get("oauth").is_some()
            || provider.get("env").is_some_and(|env| {
                env.as_table_like()
                    .is_none_or(|vars| vars.iter().any(|(k, _)| k.ends_with("_API_KEY")))
            });
        rows.insert(
            id,
            Connection {
                id: id.into(),
                name: id.into(),
                endpoint: field(provider, "base_url").into(),
                protocol: kind.into(),
                models: vec![],
                has_key: key,
                read_only: reserved(id) || external || !key || !supported(kind),
            },
        );
    }
    for (_, model) in entries(doc, "models") {
        let owner = field(model, "provider");
        let name = field(model, "model");
        if owner.trim().is_empty() || name.trim().is_empty() {
            return Err(INVALID.into());
        }
        if let Some(row) = rows.get_mut(owner) {
            // Catalog imports may route individual models to another endpoint.
            // This editor has one endpoint and one credential per provider.
            row.read_only |= !model
                .get("max_context_size")
                .and_then(Item::as_integer)
                .is_some_and(|n| n > 0)
                || model.get("base_url").is_some()
                || model.get("protocol").is_some()
                || row.models.iter().any(|m| m == name);
            row.models.push(name.into());
        }
    }
    Ok(rows)
}

pub(super) fn list(files: &[String]) -> Result<Vec<Connection>, String> {
    let doc = parse(files)?;
    Ok(connections(&doc)?.into_values().collect())
}

fn selected(doc: &DocumentMut, alias: &str) -> bool {
    doc.get("default_model").and_then(Item::as_str) == Some(alias)
        || doc.get("secondary_model").is_some_and(|secondary| {
            field(secondary, "default_model") == alias
                || secondary
                    .get("models")
                    .and_then(|models| models.get(alias))
                    .is_some()
        })
}

fn set_text(provider: &mut dyn TableLike, key: &str, text: &str) {
    if let Some(Item::Value(previous)) = provider.get_mut(key) {
        if previous.as_str() != Some(text) {
            let mut next = toml_edit::Value::from(text);
            *next.decor_mut() = previous.decor().clone();
            *previous = next;
        }
    } else {
        provider.insert(key, value(text));
    }
}

pub(super) fn edit(files: &[String], edit: &Edit) -> Result<Vec<String>, String> {
    let mut doc = parse(files)?;
    let id = edit.id.as_str();
    let remove = edit.action == "remove";
    let rows = connections(&doc)?;
    match (edit.action.as_str(), rows.get(id)) {
        ("create", None) if !reserved(id) => {}
        ("update" | "remove", Some(row)) if !row.read_only => {}
        _ => return Err(LOCKED.into()),
    }
    if !remove
        && (!supported(&edit.protocol)
            || edit.models.is_empty()
            || (edit.action == "create" && edit.api_key.is_empty()))
    {
        return Err("请选择 Kimi Code 支持的协议，填写密钥和模型。".into());
    }
    if edit.action == "update" {
        let provider = doc
            .get("providers")
            .and_then(|p| p.get(id))
            .ok_or(INVALID)?;
        // Search and feedback use this same key. Custom headers can carry
        // credentials of their own and must not follow an endpoint change.
        if (field(provider, "base_url") != edit.endpoint || !edit.api_key.is_empty())
            && ["search_url", "feedback_url", "custom_headers"]
                .iter()
                .any(|key| provider.get(*key).is_some())
        {
            return Err(
                "该连接包含独立服务地址或自定义请求头，请在 Kimi Code 中修改接口地址或密钥。"
                    .into(),
            );
        }
    }

    let mut deletions = Vec::new();
    for (alias, model) in entries(&doc, "models").filter(|(_, m)| field(m, "provider") == id) {
        if edit.action == "create" {
            return Err("已有模型引用此供应商 ID，请更换 ID。".into());
        }
        if remove || !edit.models.iter().any(|m| m == field(model, "model")) {
            if selected(&doc, alias) {
                return Err(
                    "请先在 Kimi Code 中切换默认模型或次级模型，再移除该连接或模型。".into(),
                );
            }
            deletions.push(alias.to_owned());
        }
    }
    let mut additions = Vec::new();
    if !remove {
        for name in &edit.models {
            if rows.get(id).is_some_and(|row| row.models.contains(name)) {
                continue;
            }
            let alias = format!("{id}/{name}");
            if doc
                .get("models")
                .and_then(|models| models.get(&alias))
                .is_some()
                || selected(&doc, &alias)
            {
                return Err("Kimi Code 已使用该模型别名，请更换供应商 ID 或模型。".into());
            }
            additions.push((alias, name));
        }
    }
    let providers = doc
        .entry("providers")
        .or_insert_with(table)
        .as_table_mut()
        .ok_or(INVALID)?;
    if remove {
        providers.remove(id);
    } else {
        let provider = providers
            .entry(id)
            .or_insert_with(table)
            .as_table_like_mut()
            .ok_or(INVALID)?;
        set_text(provider, "type", &edit.protocol);
        set_text(provider, "base_url", &edit.endpoint);
        if !edit.api_key.is_empty() {
            set_text(provider, "api_key", &edit.api_key);
        }
    }
    let models = doc
        .entry("models")
        .or_insert_with(table)
        .as_table_mut()
        .ok_or(INVALID)?;
    for alias in deletions {
        models.remove(&alias);
    }
    for (alias, name) in additions {
        let mut model = Table::new();
        model["provider"] = value(id);
        model["model"] = value(name.as_str());
        model["max_context_size"] = value(128_000_i64);
        models.insert(&alias, Item::Table(model));
    }
    Ok(vec![doc.to_string()])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(action: &str) -> Edit {
        Edit {
            id: "local".into(),
            name: "local".into(),
            endpoint: "https://example.test/v1".into(),
            protocol: "openai".into(),
            models: vec!["m1".into(), "m2".into()],
            api_key: if action == "create" {
                "sample-key".into()
            } else {
                String::new()
            },
            action: action.into(),
        }
    }

    const ORIGINAL: &str = r#"# user preferences
default_model = "alias"
[providers.local]
type = "openai"
api_key = "sample-key" # untouched
base_url = "https://example.test/v1" # endpoint
custom_headers = { X = "keep" }
[models.alias]
provider = "local"
model = "m1"
max_context_size = 8192
capabilities = ["image"]
[models.another]
provider = "outside"
model = "m1"
max_context_size = 4096
"#;

    #[test]
    fn edit_keeps_aliases_secrets_and_model_settings() {
        let files = edit(&[ORIGINAL.into()], &request("update")).unwrap();
        let doc = parse(&files).unwrap();
        assert_eq!(doc["default_model"].as_str(), Some("alias"));
        assert_eq!(
            doc["models"]["alias"]["max_context_size"].as_integer(),
            Some(8192)
        );
        assert_eq!(doc["models"]["local/m2"]["model"].as_str(), Some("m2"));
        assert!(files[0].contains("sample-key\" # untouched"));
        assert!(files[0].contains("v1\" # endpoint"));
        assert!(files[0].contains("capabilities = [\"image\"]"));
        assert!(files[0].contains("custom_headers = { X = \"keep\" }"));
        assert!(edit(&files, &request("remove")).is_err());
        let unselected =
            files[0].replace("default_model = \"alias\"", "default_model = \"another\"");
        let removed = edit(&[unselected], &request("remove")).unwrap();
        assert!(removed[0].contains("[models.another]"));
        assert!(!removed[0].contains("sample-key"));
        assert!(!removed[0].contains("local/m2"));
    }

    #[test]
    fn creation_does_not_take_over_accounts_or_aliases() {
        let files = edit(&[String::new()], &request("create")).unwrap();
        let row = list(&files).unwrap().remove(0);
        assert_eq!(row.models, ["m1", "m2"]);
        assert!(row.has_key && !row.read_only);
        let mut official = request("create");
        official.id = "managed:kimi-code".into();
        assert!(edit(&files, &official).is_err());
        let collision = ORIGINAL.replace("[models.another]", "[models.\"local/m2\"]");
        assert!(edit(&[collision], &request("update")).is_err());
        let secondary = ORIGINAL.replace("default_model =", "[secondary_model]\ndefault_model =");
        assert!(edit(&[secondary], &request("remove")).is_err());
        let oauth = ORIGINAL.replace(
            "type = \"openai\"",
            "type = \"kimi\"\noauth = { key = \"native\" }",
        );
        assert!(list(&[oauth.clone()]).unwrap()[0].read_only);
        assert!(edit(&[oauth], &request("update")).is_err());
    }

    #[test]
    fn model_routing_overrides_lock_only_their_provider() {
        for setting in ["base_url = 'https://model.test'", "protocol = 'anthropic'"] {
            let raw = ORIGINAL.replace("[models.alias]", &format!("[models.alias]\n{setting}"));
            assert!(list(&[raw.clone()]).unwrap()[0].read_only);
            assert!(edit(&[raw], &request("update")).is_err());
        }
    }

    #[test]
    fn service_urls_and_headers_prevent_credential_or_endpoint_changes() {
        let headers = r#"custom_headers = { X = "keep" }"#;
        for setting in [
            headers,
            "search_url = 'https://search.test'",
            "feedback_url = 'https://feedback.test'",
        ] {
            let files = [ORIGINAL.replace(headers, setting)];
            let mut req = request("update");
            assert!(edit(&files, &req).unwrap()[0].contains(setting));
            req.api_key = "replacement".into();
            assert!(edit(&files, &req).is_err());
            req.api_key.clear();
            req.endpoint = "https://different.test".into();
            assert!(edit(&files, &req).is_err());
        }
    }

    #[test]
    fn refuses_malformed_files_without_echoing_them() {
        let error = edit(&["providers = [sample-key".into()], &request("create")).unwrap_err();
        assert!(!error.contains("sample-key"));
    }
}
