//! Edit one block in Oh My Pi's models.yml and verify the complete YAML tree.
use super::{Connection, Edit};
use serde_yaml::{Mapping, Value};
use std::collections::{BTreeMap, HashSet};

const INVALID: &str = "无法解析 Oh My Pi 模型配置，请检查 models.yml 或 models.yaml。";
const MANUAL: &str = "该配置包含特殊 YAML 结构或非直连设置，请在 Oh My Pi 中编辑。";

fn supported(api: &str) -> bool {
    matches!(
        api,
        "openai-completions"
            | "openai-responses"
            | "anthropic-messages"
            | "google-generative-ai"
            | "azure-openai-responses"
    )
}

fn parse(text: &str) -> Result<Value, String> {
    // Do not expand YAML aliases or rewrite anchors shared with another provider.
    for line in text.lines().map(str::trim).filter(|s| !s.starts_with('#')) {
        if line
            .split([' ', '\t', '[', '{', ','])
            .any(|token| token.starts_with(['&', '*', '!']) || token == "<<:")
        {
            return Err(MANUAL.into());
        }
    }
    let mut doc: Value = serde_yaml::from_str(text).map_err(|_| INVALID)?;
    if doc.is_null() {
        if !text
            .lines()
            .all(|s| s.trim().is_empty() || s.trim().starts_with('#') || s.trim() == "---")
        {
            return Err(INVALID.into());
        }
        doc = Value::Mapping(Mapping::new());
    }
    if !doc.is_mapping() || (!doc["providers"].is_null() && !doc["providers"].is_mapping()) {
        return Err(INVALID.into());
    }
    Ok(doc)
}

fn connection(id: &str, node: &Value) -> Result<Connection, String> {
    if id.trim().is_empty() || !node.is_mapping() {
        return Err(INVALID.into());
    }
    let endpoint = node["baseUrl"].as_str().unwrap_or_default();
    let api = node["api"].as_str().unwrap_or_default();
    let key = node["apiKey"].as_str().unwrap_or_default().trim();
    let mut locked = !supported(api)
        || endpoint.is_empty()
        || key.is_empty()
        || key.starts_with(['!', '$'])
        || node.get("discovery").is_some()
        || node.get("modelOverrides").is_some()
        || node
            .get("auth")
            .is_some_and(|v| v.as_str() != Some("apiKey"));
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    if let Some(items) = node.get("models") {
        for model in items.as_sequence().ok_or(INVALID)? {
            let name = model["id"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or(INVALID)?;
            locked |= !seen.insert(name)
                || ["api", "baseUrl", "apiKey", "auth"]
                    .iter()
                    .any(|k| model.get(*k).is_some());
            models.push(name.to_owned());
        }
    }
    Ok(Connection {
        id: id.into(),
        name: id.into(),
        endpoint: endpoint.into(),
        protocol: api.into(),
        has_key: !key.is_empty(),
        read_only: locked || models.is_empty(),
        models,
    })
}

pub(super) fn list(files: &[String]) -> Result<Vec<Connection>, String> {
    let doc = parse(files.first().ok_or(INVALID)?)?;
    doc["providers"]
        .as_mapping()
        .into_iter()
        .flat_map(Mapping::iter)
        .map(|(key, node)| connection(key.as_str().ok_or(INVALID)?, node))
        .collect()
}

fn apply(node: &mut Value, edit: &Edit) -> Result<(), String> {
    if !supported(&edit.protocol) || edit.models.is_empty() {
        return Err("请选择 Oh My Pi 支持的直连协议并填写模型。".into());
    }
    if !edit.api_key.is_empty() {
        if edit.api_key.starts_with(['!', '$']) {
            return Err("请填写直接使用的 API Key。".into());
        }
        node["apiKey"] = Value::String(edit.api_key.clone());
    }
    let models: Vec<Value> = edit
        .models
        .iter()
        .map(|id| {
            node["models"]
                .as_sequence()
                .and_then(|items| items.iter().find(|m| m["id"].as_str() == Some(id.as_str())))
                .cloned()
                .unwrap_or_else(|| {
                    let mut model = Value::Mapping(Mapping::new());
                    model["id"] = Value::String(id.clone());
                    model
                })
        })
        .collect();
    // Both levels may hold authorization headers independent of apiKey.
    if node["baseUrl"]
        .as_str()
        .is_some_and(|url| url != edit.endpoint)
        && (node.get("headers").is_some()
            || models.iter().any(|model| model.get("headers").is_some()))
    {
        return Err("该供应商或模型包含自定义请求头，请在 Oh My Pi 中修改地址。".into());
    }
    node["baseUrl"] = Value::String(edit.endpoint.clone());
    node["api"] = Value::String(edit.protocol.clone());
    node["models"] = Value::Sequence(models);
    if connection(&edit.id, node)?.read_only {
        return Err("请填写 API Key 和有效的模型配置。".into());
    }
    Ok(())
}

// Keep the original text outside the target provider, including adjacent comments.
fn render(text: &str, doc: &Value, id: &str) -> Result<String, String> {
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut output = text.to_owned();
    let mut offset = 0;
    let mut lines = vec![];
    for line in text.split_inclusive('\n') {
        let trimmed = line.trim();
        if !trimmed.is_empty() && !trimmed.starts_with('#') {
            let indent = line.len() - line.trim_start_matches(' ').len();
            lines.push((offset, offset + line.len(), indent, trimmed));
        }
        offset += line.len();
    }
    let header = lines
        .iter()
        .position(|&(_, _, spaces, content)| spaces == 0 && content.starts_with("providers:"));
    let (start, end, indent) = if let Some(header) = header {
        let (begin, after, _, content) = lines[header];
        let tail = content["providers:".len()..]
            .split('#')
            .next()
            .unwrap_or_default()
            .trim();
        if !matches!(tail, "" | "{}" | "null" | "~") {
            return Err(MANUAL.into());
        }
        if !tail.is_empty() {
            // Preserve the header's comment and its byte offsets.
            let pos = begin
                + "providers:".len()
                + content["providers:".len()..].find(tail).ok_or(MANUAL)?;
            output.replace_range(pos..pos + tail.len(), &" ".repeat(tail.len()));
        }
        let rest = &lines[header + 1..];
        let body = &rest[..rest.iter().position(|l| l.2 == 0).unwrap_or(rest.len())];
        let indent = body.first().map_or(2, |l| l.2);
        let mut range = after..after;
        let mut found = false;
        for &(start, end, spaces, line) in body {
            if spaces < indent {
                return Err(MANUAL.into());
            }
            if spaces == indent {
                if found {
                    break;
                }
                found = line == "{}"
                    || line
                        .split_once(':')
                        .is_some_and(|(key, _)| key.trim().trim_matches(['\'', '"']) == id);
                if found {
                    range.start = start;
                }
            }
            if !found {
                range.start = end;
            }
            range.end = end;
        }
        (range.start, range.end, indent)
    } else {
        if let Some(&(start, end, _, "{}")) = lines.last() {
            output.replace_range(start..end, "");
        }
        if !output.is_empty() && !output.ends_with('\n') {
            output.push_str(eol);
        }
        output.push_str("providers:");
        output.push_str(eol);
        (output.len(), output.len(), 2)
    };
    let providers = doc["providers"].as_mapping().ok_or(MANUAL)?;
    let block = if let Some(node) = providers.get(id) {
        serde_yaml::to_string(&BTreeMap::from([(id, node)])).map_err(|_| MANUAL)?
    } else if providers.is_empty() {
        "{}".to_string()
    } else {
        String::new()
    };
    let mut replacement = String::new();
    if !output[..start].ends_with('\n') {
        replacement.push_str(eol);
    }
    for line in block.lines() {
        replacement.push_str(&" ".repeat(indent));
        replacement.push_str(line);
        replacement.push_str(eol);
    }
    output.replace_range(start..end, &replacement);
    if parse(&output)? != *doc {
        return Err(MANUAL.into());
    }
    Ok(output)
}

pub(super) fn edit(files: &[String], edit: &Edit) -> Result<Vec<String>, String> {
    let text = files.first().ok_or(INVALID)?;
    let mut doc = parse(text)?;
    if doc["providers"].is_null() {
        doc["providers"] = Value::Mapping(Mapping::new());
    }
    let providers = doc["providers"].as_mapping_mut().ok_or(INVALID)?;
    let id = edit.id.as_str();
    match (edit.action.as_str(), providers.get(id)) {
        ("create", None) => {
            let mut node = Value::Mapping(Mapping::new());
            apply(&mut node, edit)?;
            providers.insert(Value::String(id.into()), node);
        }
        ("update" | "remove", Some(node)) if !connection(id, node)?.read_only => {
            if edit.action == "remove" {
                providers.remove(id);
            } else {
                apply(providers.get_mut(id).ok_or(INVALID)?, edit)?;
            }
        }
        _ => return Err(MANUAL.into()),
    }
    Ok(vec![render(text, &doc, id)?])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(action: &str) -> Edit {
        Edit {
            action: action.into(),
            id: "local".into(),
            endpoint: "https://example.test/v1".into(),
            protocol: "openai-completions".into(),
            models: vec!["m1".into(), "m2".into()],
            api_key: if action == "create" {
                "sample-key".into()
            } else {
                String::new()
            },
            ..Default::default()
        }
    }

    const ORIGINAL: &str = r#"# shared
providers:
  local:
    api: openai-responses
    apiKey: sample-key
    baseUrl: https://example.test/v1
    headers: {X-Client: keep}
    models:
      - id: m1
        contextWindow: 8192
      - id: old
  # keep this comment
  other:
    auth: none
    baseUrl: http://localhost
otherSettings: "unchanged"
"#;

    #[test]
    fn preserves_other_providers_model_options_and_secret() {
        let files = edit(&[ORIGINAL.into()], &request("update")).unwrap();
        let doc = parse(&files[0]).unwrap();
        let node = &doc["providers"]["local"];
        assert_eq!(node["apiKey"].as_str(), Some("sample-key"));
        assert_eq!(node["headers"]["X-Client"].as_str(), Some("keep"));
        assert_eq!(node["models"][0]["contextWindow"].as_u64(), Some(8192));
        let rows = list(&files).unwrap();
        assert_eq!(rows[0].models, ["m1", "m2"]);
        assert!(rows[0].has_key && !rows[0].read_only && rows[1].read_only);
        let removed = edit(&files, &request("remove")).unwrap();
        assert!(removed[0].ends_with(&ORIGINAL[ORIGINAL.find("  # keep").unwrap()..]));
        assert!(!removed[0].contains("sample-key"));
    }

    #[test]
    fn endpoint_change_never_forwards_provider_or_model_headers() {
        let plain = ORIGINAL.replace("    headers: {X-Client: keep}\n", "");
        let custom = plain.replace("- id: m1", "- id: m1\n        headers: {X-Client: keep}");
        let mut req = request("update");
        let kept = edit(std::slice::from_ref(&custom), &req).unwrap();
        let doc = parse(&kept[0]).unwrap();
        assert_eq!(
            doc["providers"]["local"]["models"][0]["headers"]["X-Client"].as_str(),
            Some("keep")
        );

        req.endpoint = "https://changed.test/v1".into();
        req.api_key = "replacement".into();
        for source in [ORIGINAL.to_owned(), custom] {
            assert!(edit(&[source], &req).unwrap_err().contains("自定义请求头"));
        }
        assert!(edit(&[plain], &req).is_ok());
    }

    #[test]
    fn creates_removes_and_reuses_empty_blocks() {
        for empty in [
            "",
            "{}",
            "# note\r\nproviders: {} # custom",
            "providers:\n  {}\n",
            "settings: 42",
        ] {
            let files = edit(&[empty.into()], &request("create")).unwrap();
            let rows = list(&files).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].protocol, "openai-completions");
            let files = edit(&files, &request("remove")).unwrap();
            assert!(list(&files).unwrap().is_empty());
            assert!(edit(&files, &request("create")).is_ok());
        }
    }

    #[test]
    fn special_auth_overrides_and_unsafe_yaml_are_never_rewritten() {
        for special in [
            "auth: oauth",
            "discovery: {type: proxy}",
            "modelOverrides: {}",
        ] {
            let source = ORIGINAL.replace("headers: {X-Client: keep}", special);
            assert!(list(std::slice::from_ref(&source)).unwrap()[0].read_only);
            assert!(edit(&[source], &request("remove")).is_err());
        }
        for bad in [
            "providers: [sample-key",
            "providers:\n  x: &shared {}\n  y: *shared",
            "providers: {external: {apiKey: sample-key}}",
            "providers: {}\n---\nproviders: {}",
        ] {
            let error = edit(&[bad.into()], &request("create")).unwrap_err();
            assert!(!error.contains("sample-key"));
        }
        let mut unsupported = request("create");
        unsupported.protocol = "custom".into();
        assert!(edit(&[String::new()], &unsupported).is_err());
    }
}
