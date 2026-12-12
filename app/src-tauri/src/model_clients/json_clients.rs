//! Copilot CLI keeps separate arrays for providers and models. WorkBuddy
//! flattens a provider onto each model. Antigravity uses private launch profiles.
use super::{Client, Connection, Edit, INVALID};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub(super) fn parse(raw: &str) -> Result<Value, String> {
    parse_document(raw, false).map(|(doc, _)| doc)
}

// WorkBuddy also accepts the old top-level model array. Normalize it only
// while editing, then restore that shape so older clients keep reading it.
fn parse_document(raw: &str, workbuddy: bool) -> Result<(Value, bool), String> {
    if raw.trim().is_empty() {
        return Ok((json!({}), false));
    }
    // Parsing JSON as YAML also detects duplicate mapping keys instead of
    // silently dropping one when serde_json builds a Value.
    let value: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
    if serde_yaml::from_str::<serde_yaml::Value>(raw).is_err() {
        return Err(INVALID.into());
    }
    match value {
        Value::Object(_) => Ok((value, false)),
        Value::Array(_) if workbuddy => {
            let mut doc = json!({});
            doc["models"] = value;
            Ok((doc, true))
        }
        _ => Err(INVALID.into()),
    }
}
fn array<'a>(doc: &'a Value, key: &str) -> Result<&'a [Value], String> {
    match doc.get(key) {
        None => Ok(&[]),
        Some(Value::Array(v)) => Ok(v),
        _ => Err(INVALID.into()),
    }
}
fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or_default()
}
fn is_key(v: &Value) -> bool {
    !text(v, "apiKey").is_empty()
}
fn native_key(v: &Value) -> bool {
    v.get("apiKey").is_some_and(|key| {
        key.as_str().is_none_or(|key| {
            key.contains("${") || key.chars().any(char::is_control) || key.trim() != key
        })
    })
}

// An omitted default is supported. Never reinterpret malformed fields as defaults.
fn optional_text<'a>(item: &'a Value, field: &str) -> Option<&'a str> {
    item.get(field).map_or(Some(""), Value::as_str)
}

fn copilot_protocol(item: &Value) -> &'static str {
    match (optional_text(item, "type"), optional_text(item, "wireApi")) {
        (Some("openai" | ""), Some("responses")) => "openai-responses",
        (Some("openai" | ""), Some("completions" | "")) => "openai-completions",
        (Some("anthropic"), Some("")) => "anthropic-messages",
        _ => "custom",
    }
}

// Fill the original slots in the requested order, preserving unrelated rows
// in place for metadata edits. Extra models follow the last existing slot.
fn replace_models(rows: &[Value], owner: &str, id: &str, replacement: Vec<Value>) -> Value {
    let last = rows.iter().rposition(|row| text(row, owner) == id);
    let mut pending = replacement.into_iter();
    let mut models = Vec::with_capacity(rows.len());
    for (index, row) in rows.iter().enumerate() {
        if text(row, owner) != id {
            models.push(row.clone());
        } else if Some(index) == last {
            models.extend(&mut pending);
        } else {
            models.extend(pending.next());
        }
    }
    models.extend(pending);
    Value::Array(models)
}

pub(super) fn list(client: Client, raw: &str) -> Result<Vec<Connection>, String> {
    let (doc, _) = parse_document(raw, client == Client::Workbuddy)?;
    let mut result = Vec::new();
    if client == Client::Workbuddy {
        if !array(&doc, "availableModels")?.iter().all(Value::is_string) {
            return Err(INVALID.into());
        }
        let mut seen = HashSet::new();
        let mut by_owner: HashMap<String, Vec<&Value>> = HashMap::new();
        let mut order = Vec::new();
        for row in array(&doc, "models")? {
            let id = text(row, "id");
            if id.is_empty() || !seen.insert(id) {
                return Err("WorkBuddy 存在缺失或重复的模型 ID。".into());
            }
            let owner = text(row, "sivioProviderId");
            let group = if !owner.is_empty() {
                owner.to_string()
            } else if !text(row, "ccSwitchProviderId").is_empty() {
                format!("cc:{}", text(row, "ccSwitchProviderId"))
            } else {
                format!("native:{id}")
            };
            if !by_owner.contains_key(&group) {
                order.push(group.clone());
            }
            by_owner.entry(group).or_default().push(row);
        }
        for id in order {
            let rows = &by_owner[&id];
            let first = rows[0];
            let owned = rows.iter().all(|v| {
                text(v, "sivioProviderId") == id
                    && !native_key(v)
                    && !["ccSwitchProviderId", "headers", "auth", "bearerToken"]
                        .iter()
                        .any(|key| v.get(key).is_some())
                    && matches!(optional_text(v, "api"), Some("" | "openai-completions"))
                    && optional_text(v, "name").is_some()
                    && optional_text(v, "vendor").is_some()
                    && ["apiKey", "url", "vendor", "api"]
                        .iter()
                        .all(|k| v[*k] == first[*k])
            });
            result.push(Connection {
                id,
                name: [
                    text(first, "vendor"),
                    text(first, "name"),
                    text(first, "id"),
                ]
                .into_iter()
                .find(|x| !x.is_empty())
                .unwrap_or_default()
                .into(),
                endpoint: text(first, "url").into(),
                protocol: "openai-completions".into(),
                models: rows.iter().map(|v| text(v, "id").to_string()).collect(),
                has_key: is_key(first),
                read_only: !owned,
            })
        }
    } else if client == Client::Copilot {
        let providers = array(&doc, "providers")?;
        let mut models: HashMap<&str, Vec<String>> = HashMap::new();
        let mut seen = HashSet::new();
        for row in array(&doc, "models")? {
            let p = text(row, "provider");
            let id = text(row, "id");
            if p.is_empty() || id.is_empty() || !seen.insert((p, id)) {
                return Err(INVALID.into());
            }
            models.entry(p).or_default().push(id.into());
        }
        for item in providers {
            let id = text(item, "name");
            if id.is_empty() {
                return Err(INVALID.into());
            }
            let protocol = copilot_protocol(item);
            let native = protocol == "custom"
                || native_key(item)
                || [
                    "headers",
                    "bearerToken",
                    "hasBearerTokenProvider",
                    "modelProvider",
                    "azure",
                    "transport",
                ]
                .iter()
                .any(|k| item.get(k).is_some());
            result.push(Connection {
                id: id.into(),
                name: id.into(),
                endpoint: text(item, "baseUrl").into(),
                protocol: protocol.into(),
                models: models.remove(id).unwrap_or_default(),
                has_key: is_key(item) || item.get("bearerToken").is_some(),
                read_only: native,
            });
        }
        if !models.is_empty() {
            return Err("Copilot CLI 中有模型缺少对应的供应商。".into());
        }
    } else {
        for (id, v) in doc.as_object().ok_or(INVALID)? {
            if !is_key(v) || text(v, "model").is_empty() {
                return Err(INVALID.into());
            }
            result.push(Connection {
                id: id.clone(),
                name: text(v, "name").into(),
                endpoint: text(v, "endpoint").into(),
                protocol: "gemini".into(),
                models: vec![text(v, "model").into()],
                has_key: true,
                read_only: native_key(v) || optional_text(v, "name").is_none(),
            });
        }
    }
    Ok(result)
}

pub(super) fn edit(client: Client, raw: &str, edit: &Edit) -> Result<String, String> {
    let (mut doc, legacy_array) = parse_document(raw, client == Client::Workbuddy)?;
    let remove = edit.action == "remove";
    let id = &edit.id;
    if !remove && edit.api_key.contains("${") {
        return Err("请输入实际的 API Key，变量引用请在客户端中配置。".into());
    }
    match client {
        Client::Copilot => {
            let mut providers = array(&doc, "providers")?.to_vec();
            let position = providers
                .iter()
                .position(|p| text(p, "name") == id)
                .unwrap_or(providers.len());
            let mut item = if position < providers.len() {
                providers.remove(position)
            } else {
                json!({"name":id})
            };
            let rows = array(&doc, "models")?;
            let old: Vec<_> = rows.iter().filter(|m| text(m, "provider") == id).collect();
            let mut models = Vec::new();
            if !remove {
                match edit.protocol.as_str() {
                    protocol
                        if edit.action == "update"
                            && protocol == copilot_protocol(&item)
                            && protocol != "custom" => {}
                    "anthropic-messages" => {
                        item["type"] = json!("anthropic");
                        item.as_object_mut().ok_or(INVALID)?.remove("wireApi");
                    }
                    "openai-completions" | "openai-responses" => {
                        item["type"] = json!("openai");
                        item["wireApi"] = json!(edit.protocol.trim_start_matches("openai-"));
                    }
                    _ => return Err(INVALID.into()),
                }
                item["baseUrl"] = json!(edit.endpoint);
                if !edit.api_key.is_empty() {
                    item["apiKey"] = json!(edit.api_key);
                }
                providers.insert(position, item);
                for model in &edit.models {
                    models.push(
                        old.iter()
                            .find(|m| text(m, "id") == model)
                            .map(|m| (**m).clone())
                            .unwrap_or_else(|| json!({"id":model,"provider":id})),
                    );
                }
            }
            doc["models"] = replace_models(rows, "provider", id, models);
            doc["providers"] = Value::Array(providers);
        }
        Client::Workbuddy => {
            let rows = array(&doc, "models")?;
            let old: Vec<_> = rows
                .iter()
                .filter(|m| text(m, "sivioProviderId") == id)
                .collect();
            let previous: HashSet<_> = old.iter().map(|v| text(v, "id").to_string()).collect();
            let next: &[String] = if remove { &[] } else { &edit.models };
            let mut models = Vec::new();
            if !remove && edit.protocol != "openai-completions" {
                return Err(INVALID.into());
            }
            for model in next {
                if rows
                    .iter()
                    .any(|m| text(m, "sivioProviderId") != id && text(m, "id") == model)
                {
                    return Err("WorkBuddy 已有同名模型，请使用不同的模型 ID。".into());
                }
                let name = if edit.name.is_empty() { id } else { &edit.name };
                let mut row = old
                    .iter()
                    .find(|v| text(v, "id") == model)
                    .map(|v| (**v).clone())
                    .unwrap_or_else(|| {
                        let mut new = json!({"id":model, "sivioProviderId":id, "name":name});
                        if let Some(first) = old.first() {
                            for key in ["api", "apiKey"] {
                                if let Some(value) = first.get(key) {
                                    new[key] = value.clone();
                                }
                            }
                        }
                        new
                    });
                if row.get("name").is_some() && text(&row, "name") == text(&row, "vendor") {
                    row["name"] = json!(name);
                }
                row["vendor"] = json!(name);
                row["url"] = json!(edit.endpoint);
                if !edit.api_key.is_empty() {
                    row["apiKey"] = json!(edit.api_key);
                }
                models.push(row);
            }
            doc["models"] = replace_models(rows, "sivioProviderId", id, models);
            if let Some(available) = doc.get_mut("availableModels") {
                let items = available.as_array_mut().ok_or(INVALID)?;
                if !items.iter().all(Value::is_string) {
                    return Err(INVALID.into());
                }
                if !items.is_empty() {
                    // Existing IDs absent from the allowlist were intentionally
                    // disabled. Only opt in genuinely new models.
                    items.retain(|v| {
                        !previous.contains(v.as_str().unwrap_or_default())
                            || next.iter().any(|s| v == s.as_str())
                    });
                    for model in next {
                        if !previous.contains(model) && !items.iter().any(|v| v == model.as_str()) {
                            items.push(json!(model));
                        }
                    }
                }
            }
        }
        Client::Agy => {
            if remove {
                doc.as_object_mut().ok_or(INVALID)?.remove(id);
            } else {
                if edit.models.len() != 1 || edit.protocol != "gemini" {
                    return Err("Antigravity 每个启动配置需要一个 Gemini 模型显示名。".into());
                }
                if !edit.api_key.is_empty() {
                    doc[id]["apiKey"] = json!(edit.api_key);
                }
                if !is_key(&doc[id]) {
                    return Err("请提供 Gemini API Key。".into());
                }
                doc[id]["name"] = json!(if edit.name.is_empty() { id } else { &edit.name });
                doc[id]["model"] = json!(edit.models[0]);
                doc[id]["endpoint"] = json!(edit.endpoint);
            }
        }
        _ => return Err(INVALID.into()),
    }
    let output = if legacy_array { &doc["models"] } else { &doc };
    Ok(serde_json::to_string_pretty(output).map_err(|_| INVALID)? + "\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn update() -> Edit {
        Edit {
            id: "local".into(),
            action: "update".into(),
            name: "Local".into(),
            endpoint: "https://example.test/v1".into(),
            protocol: "openai-completions".into(),
            models: vec!["first".into(), "second".into()],
            ..Default::default()
        }
    }

    #[test]
    fn workbuddy_legacy_array_roundtrips_native_rows_and_keeps_array_shape() {
        let original = json!([
            {"id":"outside", "vendor":"Other", "custom":{"limit":4096}},
            {"id":"managed", "ccSwitchProviderId":"cc", "apiKey":"fixture"}
        ]);
        let raw = original.to_string();
        let listed = list(Client::Workbuddy, &raw).unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().all(|row| row.read_only));

        let mut req = update();
        req.action = "create".into();
        let created = edit(Client::Workbuddy, &raw, &req).unwrap();
        let next = list(Client::Workbuddy, &created).unwrap();
        assert_eq!(next[2].models, req.models);
        assert!(!next[2].read_only);
        req.action = "update".into();
        req.models = vec!["second".into()];
        let updated = edit(Client::Workbuddy, &created, &req).unwrap();
        let rows: Vec<Value> = serde_json::from_str(&updated).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[2]["id"], "second");
        req.action = "remove".into();
        let removed = edit(Client::Workbuddy, &updated, &req).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&removed).unwrap(), original);
    }

    #[test]
    fn only_workbuddy_accepts_legacy_arrays_and_still_rejects_duplicate_keys() {
        assert!(list(Client::Workbuddy, "[]").unwrap().is_empty());
        let duplicate = r#"[{"id":"first","id":"second"}]"#;
        assert!(list(Client::Workbuddy, duplicate).is_err());
        assert!(edit(Client::Workbuddy, duplicate, &update()).is_err());
        assert!(parse("[]").is_err());
        for client in [Client::Copilot, Client::Agy] {
            assert!(list(client, "[]").is_err());
            assert!(edit(client, "[]", &update()).is_err());
        }
    }

    #[test]
    fn workbuddy_preserves_disabled_models_and_inherits_only_provider_fields() {
        let mut row = json!({
            "id":"first", "sivioProviderId":"local", "vendor":"Old", "name":"Custom name",
            "api":"openai-completions", "apiKey":"fixture", "url":"https://example.test/v1",
            "modelOptions":{"context":8192}
        });
        let first = row.clone();
        row["id"] = json!("second");
        row["name"] = json!("Old");
        let old = json!({
            "models":[first, {"id":"outside","vendor":"Other"}, row, {"id":"last"}],
            "availableModels":["outside","second"], "metadata":{"untouched":true}
        });
        let mut req = update();
        let saved = edit(Client::Workbuddy, &old.to_string(), &req).unwrap();
        let next = parse(&saved).unwrap();
        assert_eq!(next["availableModels"], old["availableModels"]);
        assert_eq!(next["models"][0]["name"], "Custom name");
        assert_eq!(next["models"][1], old["models"][1]);
        assert_eq!(next["models"][2]["name"], "Local");
        assert_eq!(next["models"][2]["modelOptions"], row["modelOptions"]);
        assert_eq!(next["metadata"], old["metadata"]);
        req.models = vec!["first".into(), "added".into()];
        let saved = edit(Client::Workbuddy, &saved, &req).unwrap();
        let next = parse(&saved).unwrap();
        assert_eq!(next["availableModels"], json!(["outside", "added"]));
        let added = &next["models"][2];
        assert_eq!(added["api"], "openai-completions");
        assert_eq!(added["apiKey"], "fixture");
        assert!(added.get("modelOptions").is_none());
        assert!(!list(Client::Workbuddy, &saved).unwrap()[0].read_only);
    }

    #[test]
    fn workbuddy_unsupported_protocol_or_credential_is_read_only() {
        let raw = json!({"models":[
            {"id":"first","sivioProviderId":"one","api":"custom"},
            {"id":"second","sivioProviderId":"two","apiKey":{"keyCommand":"external"}},
            {"id":"third","sivioProviderId":"three","headers":{"x-credential":"external"}}
        ]});
        assert!(list(Client::Workbuddy, &raw.to_string())
            .unwrap()
            .iter()
            .all(|row| row.read_only));
        assert!(list(Client::Workbuddy, r#"{"availableModels":[{"id":"first"}]}"#).is_err());
    }

    #[test]
    fn copilot_retains_interleaved_models_and_omitted_protocol_defaults() {
        let old = json!({
            "providers":[{"name":"local","baseUrl":"https://example.test/v1","metadata":true},{"name":"other"}],
            "models":[
                {"provider":"local","id":"first","maxPromptTokens":4096},
                {"provider":"other","id":"second"},
                {"provider":"local","id":"second","displayName":"Two"},
                {"provider":"other","id":"last"}
            ]
        });
        let mut req = update();
        let raw = edit(Client::Copilot, &old.to_string(), &req).unwrap();
        assert_eq!(parse(&raw).unwrap(), old);
        req.models = vec!["second".into(), "first".into(), "new".into()];
        let next = parse(&edit(Client::Copilot, &raw, &req).unwrap()).unwrap();
        assert_eq!(next["models"][0], old["models"][2]);
        assert_eq!(next["models"][1], old["models"][1]);
        assert_eq!(next["models"][2], old["models"][0]);
        assert_eq!(next["models"][3]["id"], "new");
        assert_eq!(next["models"][4], old["models"][3]);
    }

    #[test]
    fn unsupported_copilot_fields_and_dynamic_keys_are_not_overwritten() {
        let raw = json!({"providers":[
            {"name":"a","type":{}},
            {"name":"b","wireApi":false},
            {"name":"c","type":"anthropic","wireApi":"custom"},
            {"name":"d","apiKey":"${VARIABLE}"}
        ]});
        assert!(list(Client::Copilot, &raw.to_string())
            .unwrap()
            .iter()
            .all(|row| row.read_only));
        let mut req = update();
        req.api_key = "${VARIABLE}".into();
        for client in [Client::Workbuddy, Client::Copilot, Client::Agy] {
            assert!(edit(client, "{}", &req).is_err());
        }
    }
}
