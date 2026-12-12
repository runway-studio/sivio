//! DeepSeek Harness uses a Cordis patch per profile and a shared v1 credential store.
//! The parent owns the snapshot, file locks and rollback. Never resolve environment keys.
use super::{valid_url, Connection, Edit};
use serde_yaml::{Mapping, Value};
use std::collections::HashSet;

const ADAPTER: &str = "llm-pi-ai";
const BAD_PATCH: &str = "DeepSeek Harness 配置格式不受支持，请先在客户端检查 cordis.patch.yml";
const BAD_KEYS: &str = "DeepSeek Harness 凭据文件格式不受支持，请先在客户端检查或迁移";
const UNSAFE: &str = "配置包含动态 YAML 或无法安全保留的结构，请在 DeepSeek Harness 中编辑";

fn patches(text: &str) -> Result<Vec<Value>, String> {
    if text.lines().all(|line| {
        let line = line.trim();
        line.is_empty() || line.starts_with('#')
    }) {
        return Ok(Vec::new());
    }
    let rows: Vec<Value> = serde_yaml::from_str(text).map_err(|_| BAD_PATCH)?;
    if rows.iter().any(|row| !row.is_mapping()) {
        return Err(BAD_PATCH.into());
    }
    Ok(rows)
}

fn key_store(text: &str) -> Result<Value, String> {
    if text.trim().is_empty() {
        let mut store = new_mapping();
        store["version"] = 1_u64.into();
        store["refs"] = new_mapping();
        store["records"] = new_mapping();
        return Ok(store);
    }
    let doc: Value = serde_yaml::from_str(text).map_err(|_| BAD_KEYS)?;
    if doc["version"].as_u64() != Some(1)
        || !doc["records"].is_null() && !doc["records"].is_mapping()
        || !doc["refs"].is_null() && !doc["refs"].is_mapping()
        || doc["refs"].as_mapping().is_some_and(|refs| {
            refs.iter()
                .any(|(key, value)| !key.is_string() || !value.is_string())
        })
    {
        return Err(BAD_KEYS.into());
    }
    Ok(doc)
}

fn valid_id(id: &str) -> bool {
    !matches!(id, "deepseek-official" | "deepseek-account")
        && id.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit())
        })
}

fn supported(api: &str) -> bool {
    matches!(
        api,
        "openai-completions" | "openai-responses" | "anthropic-messages"
    )
}

struct Snapshot {
    rows: Vec<Value>,
    adapter: usize,
    store: Value,
    local_keys: bool,
    external: HashSet<String>,
}

impl Snapshot {
    fn parse(files: &[String]) -> Result<Self, String> {
        let [profile_text, keys, home_text, profile] = files else {
            return Err(BAD_PATCH.into());
        };
        if !matches!(profile.as_str(), "desktop" | "web" | "headless" | "acp") {
            return Err("请选择有效的 DeepSeek Harness 配置".into());
        }
        let rows = patches(profile_text)?;
        let home = patches(home_text)?;
        let mut adapter = None;
        let mut local_keys = profile != "headless";
        let mut external = HashSet::new();
        for (i, row) in rows.iter().chain(&home).enumerate() {
            match row["id"].as_str() {
                Some(ADAPTER) => {
                    if i >= rows.len() {
                        if row.get("config").is_some() || row.get("disabled").is_some() {
                            return Err("主目录的 cordis.patch.yml 覆盖了模型配置，请先在 DeepSeek Harness 中处理".into());
                        }
                    } else if adapter.replace(i).is_some() {
                        return Err(
                            "当前配置有多个 llm-pi-ai 条目，请先在 DeepSeek Harness 中合并".into(),
                        );
                    } else if row
                        .get("disabled")
                        .is_some_and(|v| v.as_bool() != Some(false))
                    {
                        return Err(
                            "当前配置已停用 llm-pi-ai，请先在 DeepSeek Harness 中启用".into()
                        );
                    }
                }
                Some("credentials") => {
                    if let Some(disabled) = row.get("disabled") {
                        local_keys = disabled.as_bool() == Some(false);
                    }
                    if row["config"].get("path").is_some() || row["config"].get("dshHome").is_some()
                    {
                        return Err("DeepSeek Harness 使用自定义凭据路径，请在客户端管理".into());
                    }
                }
                _ => {}
            }
            if let Some(plugins) = row["insert"].as_sequence() {
                for plugin in plugins {
                    if plugin["name"].as_str() == Some("@deepseek-ai/dsh-llm-pi-ai/provider") {
                        external.insert(
                            plugin["config"]["provider"]
                                .as_str()
                                .ok_or(BAD_PATCH)?
                                .to_owned(),
                        );
                    }
                }
            }
        }
        let adapter = adapter.unwrap_or(rows.len());
        if let Some(row) = rows.get(adapter) {
            if row.get("config").is_some_and(|v| !v.is_mapping())
                || row["config"]
                    .get("providers")
                    .is_some_and(|v| !v.is_mapping())
            {
                return Err(BAD_PATCH.into());
            }
        }
        Ok(Self {
            rows,
            adapter,
            store: key_store(keys)?,
            local_keys,
            external,
        })
    }

    fn providers(&self) -> Option<&Mapping> {
        self.rows.get(self.adapter)?["config"]["providers"].as_mapping()
    }

    fn connection(&self, id: &str, native: &Value) -> Connection {
        let endpoint = native["baseURL"]
            .as_str()
            .filter(|v| valid_url(v))
            .unwrap_or_default();
        let protocol = native["api"].as_str().unwrap_or_default();
        let mut models = Vec::new();
        let mut seen = HashSet::new();
        let mut read_only = !valid_id(id)
            || !supported(protocol)
            || endpoint.is_empty()
            || self.external.contains(id)
            || native.get("modelOverrides").is_some();
        for model in native["models"].as_sequence().into_iter().flatten() {
            let Some(name) = model["id"].as_str().filter(|name| !name.trim().is_empty()) else {
                read_only = true;
                continue;
            };
            read_only |=
                !seen.insert(name) || model.get("baseURL").is_some() || model.get("api").is_some();
            models.push(name.to_owned());
        }
        read_only |= models.is_empty();
        let has_key = self.local_keys
            && native["apiKeyEnv"]
                .as_str()
                .and_then(|key| self.store["refs"][key].as_str())
                .is_some_and(|s| !s.trim().is_empty());
        Connection {
            id: id.into(),
            name: native["displayName"].as_str().unwrap_or(id).into(),
            endpoint: endpoint.into(),
            protocol: protocol.into(),
            models,
            has_key,
            read_only,
        }
    }
}

pub(super) fn list(files: &[String]) -> Result<Vec<Connection>, String> {
    let state = Snapshot::parse(files)?;
    state
        .providers()
        .into_iter()
        .flatten()
        .map(|(key, value)| {
            if !value.is_mapping() {
                return Err(BAD_PATCH.into());
            }
            Ok(state.connection(key.as_str().ok_or(BAD_PATCH)?, value))
        })
        .collect()
}

// Deserializing YAML expands aliases and can discard explicit tags. Never
// re-emit such a block. Other Cordis plugins stay in their original text.
fn dynamic(text: &str) -> bool {
    static MARKERS: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(^|[\s,\[\{])([!&*]\S|<<\s*:)").unwrap());
    text.lines()
        .any(|line| !line.trim_start().starts_with('#') && MARKERS.is_match(line))
}

fn render_profile(original: &str, state: &Snapshot, entry: Value) -> Result<String, String> {
    let mut updated = state.rows.clone();
    let mut output = original.to_owned();
    let mut cursor = 0;
    let mut starts = Vec::new();
    let mut empty = None;
    for line in original.split_inclusive('\n') {
        let trimmed = line.trim_end();
        if trimmed == "-" || trimmed.starts_with("- ") {
            starts.push(cursor);
        }
        if trimmed == "[]" || trimmed.starts_with("[] #") {
            empty = Some(cursor);
        }
        cursor += line.len();
    }
    let mut encoded = serde_yaml::to_string(std::slice::from_ref(&entry)).map_err(|_| BAD_PATCH)?;
    if original.contains("\r\n") {
        encoded = encoded.replace('\n', "\r\n");
    }
    if state.adapter == updated.len() {
        if let Some(offset) = empty {
            output.replace_range(offset..offset + 2, "");
        }
        if !output.is_empty() && !output.ends_with('\n') {
            output.push('\n');
        }
        output.push_str(&encoded);
        updated.push(entry);
    } else {
        if starts.len() != updated.len() {
            return Err(UNSAFE.into());
        }
        let begin = starts[state.adapter];
        let mut end = starts
            .get(state.adapter + 1)
            .copied()
            .unwrap_or(original.len());
        // Comments separating this plugin from the next one belong to the user.
        for line in original[begin..end].split_inclusive('\n').rev() {
            if !line.trim().is_empty() && !line.trim_start().starts_with('#') {
                break;
            }
            end -= line.len();
        }
        if dynamic(&original[begin..end]) {
            return Err(UNSAFE.into());
        }
        output.replace_range(begin..end, &encoded);
        updated[state.adapter] = entry;
    }
    if patches(&output)? != updated {
        return Err(UNSAFE.into());
    }
    Ok(output)
}

// A reference can be used in another profile or a plugin. Rotate to a fresh
// name rather than mutating an existing value, and never GC on profile removal.
fn store_key(
    files: &[String],
    state: &mut Snapshot,
    edit: &Edit,
) -> Result<(String, String), String> {
    if !state.local_keys {
        return Err(
            "当前配置未启用本地凭据存储，请先在 DeepSeek Harness 中启用 credentials".into(),
        );
    }
    if dynamic(&files[1]) {
        return Err(UNSAFE.into());
    }
    if state.store["refs"].is_null() {
        state.store["refs"] = Value::Mapping(Mapping::new());
    }
    let refs = state.store["refs"].as_mapping_mut().ok_or(BAD_KEYS)?;
    let base = format!("SIVIO_DSH_{}_{}", files[3], edit.id.replace('-', "_")).to_ascii_uppercase();
    let reserved: HashSet<_> = [&files[0], &files[2]]
        .into_iter()
        .flat_map(|text| text.split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_'))
        .filter(|token| token.starts_with(&base))
        .collect();
    let mut reference = base.clone();
    let mut counter = 1;
    while refs.contains_key(reference.as_str()) || reserved.contains(reference.as_str()) {
        counter += 1;
        reference = format!("{base}_{counter}");
    }
    refs.insert(reference.clone().into(), edit.api_key.clone().into());
    let encoded = render_store(&files[1], &state.store, &reference, &edit.api_key)?;
    if key_store(&encoded)? != state.store {
        return Err(BAD_KEYS.into());
    }
    Ok((encoded, reference))
}

// Keep the normal block-form credential document byte-for-byte except for
// the new line. For inline maps/null refs use the verified YAML round trip.
fn render_store(text: &str, store: &Value, name: &str, key: &str) -> Result<String, String> {
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        offset += line.len();
        if line
            .split('#')
            .next()
            .is_some_and(|s| s.trim_end() == "refs:")
        {
            let indent = text[offset..]
                .lines()
                .find(|s| !s.trim().is_empty() && !s.trim_start().starts_with('#'))
                .map_or(0, |s| s.len() - s.trim_start_matches(' ').len());
            let mut output = text.to_string();
            let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
            if !line.ends_with('\n') {
                output.push_str(eol);
                offset = output.len();
            }
            let quoted = serde_json::to_string(key).map_err(|_| BAD_KEYS)?;
            let padding = " ".repeat(if indent == 0 { 2 } else { indent });
            output.insert_str(offset, &format!("{padding}{name}: {quoted}{eol}"));
            return Ok(output);
        }
    }
    serde_yaml::to_string(store).map_err(|_| BAD_KEYS.into())
}

fn new_mapping() -> Value {
    Value::Mapping(Mapping::new())
}

pub(super) fn edit(files: &[String], edit: &Edit) -> Result<Vec<String>, String> {
    let mut state = Snapshot::parse(files)?;
    if !valid_id(&edit.id) {
        return Err("供应商 ID 仅支持小写字母、数字及单个连字符，不能使用内置账户名称".into());
    }
    let id = edit.id.as_str();
    let previous = state.providers().and_then(|p| p.get(id));
    if state.external.contains(id) {
        return Err("该供应商由其他插件管理，请在 DeepSeek Harness 中编辑".into());
    }
    match (edit.action.as_str(), previous) {
        ("create", None) => {}
        ("create", _) => return Err("供应商 ID 已存在".into()),
        ("update" | "remove", Some(value)) if !state.connection(id, value).read_only => {}
        ("update" | "remove", _) => return Err("供应商不存在或由 DeepSeek Harness 管理".into()),
        _ => return Err("不支持的配置操作".into()),
    }

    let mut output = files.to_vec();
    let mut entry = state
        .rows
        .get(state.adapter)
        .cloned()
        .unwrap_or_else(new_mapping);
    entry["id"] = ADAPTER.into();
    if entry["config"].is_null() {
        entry["config"] = new_mapping();
    }
    if entry["config"]["providers"].is_null() {
        entry["config"]["providers"] = new_mapping();
    }
    let providers = entry["config"]["providers"]
        .as_mapping_mut()
        .ok_or(BAD_PATCH)?;
    if edit.action == "remove" {
        providers.shift_remove(id);
    } else {
        if !supported(&edit.protocol) || !valid_url(&edit.endpoint) {
            return Err("请检查 DeepSeek Harness 的 API 协议与基础地址".into());
        }
        let mut seen = HashSet::new();
        if edit.models.is_empty()
            || edit
                .models
                .iter()
                .any(|m| m.trim().is_empty() || !seen.insert(m))
        {
            return Err("请填写至少一个模型，模型 ID 不可为空或重复".into());
        }
        let mut native = previous.cloned().unwrap_or_else(new_mapping);
        if let Some(previous) = previous {
            // The client may still resolve environment credentials even if
            // there is no stored secret in this profile's credential file.
            if previous["baseURL"].as_str() != Some(edit.endpoint.as_str()) {
                if previous.get("headers").is_some()
                    || previous["models"]
                        .as_sequence()
                        .is_some_and(|items| items.iter().any(|m| m.get("headers").is_some()))
                {
                    return Err("该供应商包含自定义请求头，请在 DeepSeek Harness 中修改地址".into());
                }
                if edit.api_key.is_empty() {
                    return Err("变更接口地址时，请重新输入对应的 API Key".into());
                }
            }
        }
        native["displayName"] = if edit.name.is_empty() {
            id.into()
        } else {
            edit.name.clone().into()
        };
        native["baseURL"] = edit.endpoint.clone().into();
        native["api"] = edit.protocol.clone().into();
        // Reorder by id, retaining model-specific limits, capability and reasoning settings.
        let prior_models = native["models"].as_sequence();
        let models: Vec<Value> = edit
            .models
            .iter()
            .map(|model| {
                prior_models
                    .and_then(|items| {
                        items
                            .iter()
                            .find(|m| m["id"].as_str() == Some(model.as_str()))
                    })
                    .cloned()
                    .unwrap_or_else(|| {
                        let mut item = new_mapping();
                        item["id"] = model.clone().into();
                        item
                    })
            })
            .collect();
        // DSH rejects a model when its compat fields do not apply to the
        // new protocol. Only retained models can carry settings forward.
        if let Some(previous) = previous {
            if previous["api"].as_str() != Some(edit.protocol.as_str())
                && (previous.get("compat").is_some()
                    || models.iter().any(|model| model.get("compat").is_some()))
            {
                return Err(
                    "该供应商或模型包含协议兼容设置，请在 DeepSeek Harness 中修改协议".into(),
                );
            }
        }
        native["models"] = Value::Sequence(models);
        if !edit.api_key.trim().is_empty() {
            let (keys, reference) = store_key(files, &mut state, edit)?;
            output[1] = keys;
            native["apiKeyEnv"] = reference.into();
        } else if edit.action == "create" {
            return Err("新增 DeepSeek Harness 自定义供应商需要填写 API Key".into());
        }
        providers.insert(id.into(), native);
    }
    output[0] = render_profile(&files[0], &state, entry)?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(profile: &str, keys: &str) -> Vec<String> {
        vec![profile.into(), keys.into(), String::new(), "desktop".into()]
    }

    fn request(action: &str) -> Edit {
        Edit {
            action: action.to_owned(),
            id: "demo-api".into(),
            name: "测试服务".into(),
            protocol: "openai-completions".into(),
            endpoint: "https://example.test/v1".into(),
            api_key: if action == "create" {
                "test-key".into()
            } else {
                String::new()
            },
            models: vec!["large".into(), "small".into()],
        }
    }

    const PATCH: &str = r#"- id: llm-pi-ai
  config:
    other: keep
    providers:
      demo-api:
        api: openai-completions
        apiKeyEnv: SHARED
        baseURL: https://example.test/v1
        headers:
          X-Client: custom
        models:
          - id: small
            contextWindow: 8192
            input: [text, image]
          - id: obsolete
      native:
        apiKeyEnv: SHARED
- id: custom
  config:
    untouched: true # preserve plugin
"#;
    const KEYS: &str = "version: 1\nrefs:\n  SHARED: mock-shared-key\n  SIVIO_DSH_DESKTOP_DEMO_API: existing-key\nrecords:\n  llm-pi-ai/test:\n    kind: grant\n    payload: {type: oauth, opaque: untouched}\n";

    #[test]
    fn initializes_factory_profile_and_does_not_expose_secrets() {
        let files = snapshot("# factory config\n[]\n", "");
        assert!(list(&files).unwrap().is_empty());
        let next = edit(&files, &request("create")).unwrap();
        assert_eq!(next[2..], files[2..]);
        assert!(next[0].contains("# factory config"));
        assert!(!next[0].contains("test-key"));
        let entries = list(&next).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "测试服务");
        assert_eq!(entries[0].models, ["large", "small"]);
        assert!(entries[0].has_key && !entries[0].read_only);
        assert!(!serde_json::to_string(&entries)
            .unwrap()
            .contains("test-key"));
        assert!(edit(&next, &request("create")).is_err());
    }

    #[test]
    fn empty_key_retains_reference_and_metadata_follows_model_id() {
        let files = snapshot(PATCH, KEYS);
        let next = edit(&files, &request("update")).unwrap();
        assert_eq!(next[1], files[1]);
        assert!(
            next[0].ends_with("- id: custom\n  config:\n    untouched: true # preserve plugin\n")
        );
        let config = &patches(&next[0]).unwrap()[0]["config"];
        assert_eq!(config["other"].as_str(), Some("keep"));
        let provider = &config["providers"]["demo-api"];
        assert_eq!(provider["apiKeyEnv"].as_str(), Some("SHARED"));
        assert_eq!(provider["headers"]["X-Client"].as_str(), Some("custom"));
        assert_eq!(provider["models"][1]["contextWindow"].as_u64(), Some(8192));
        assert_eq!(provider["models"][1]["input"][1].as_str(), Some("image"));
        assert!(!next[0].contains("obsolete"));
        let entries = list(&next).unwrap();
        assert!(entries
            .iter()
            .any(|row| row.id == "native" && row.read_only));
    }

    #[test]
    fn rotating_and_removing_never_overwrites_or_deletes_other_refs() {
        let files = snapshot(PATCH, KEYS);
        let mut change = request("update");
        change.api_key = "test-rotation".into();
        let next = edit(&files, &change).unwrap();
        assert!(next[1].ends_with(KEYS.split_once("refs:\n").unwrap().1));
        let old = key_store(KEYS).unwrap();
        let new = key_store(&next[1]).unwrap();
        assert_eq!(new["records"], old["records"]);
        for (key, value) in old["refs"].as_mapping().unwrap() {
            assert_eq!(&new["refs"][key], value);
        }
        let rows = patches(&next[0]).unwrap();
        let reference = rows[0]["config"]["providers"]["demo-api"]["apiKeyEnv"]
            .as_str()
            .unwrap();
        assert_eq!(new["refs"][reference].as_str(), Some("test-rotation"));
        let after = edit(&next, &request("remove")).unwrap();
        assert_eq!(next[1], after[1]);
        let connections = list(&after).unwrap();
        assert_eq!(connections.len(), 1);
        assert_eq!(connections[0].id, "native");
    }

    #[test]
    fn endpoint_changes_cannot_redirect_native_headers_or_environment_keys() {
        let mut change = request("update");
        change.endpoint = "https://another.test/v1".into();
        let no_headers = PATCH.replace("        headers:\n          X-Client: custom\n", "");
        assert!(edit(&snapshot(&no_headers, ""), &change).is_err());
        change.api_key = "replacement".into();
        assert!(edit(&snapshot(PATCH, KEYS), &change).is_err());
        assert!(edit(&snapshot(&no_headers, ""), &change).is_ok());
    }

    #[test]
    fn protocol_change_cannot_carry_incompatible_model_settings() {
        let source = PATCH.replace(
            "- id: small",
            "- id: small\n            compat: {supportsDeveloperRole: false}",
        );
        let files = snapshot(&source, KEYS);
        let mut change = request("update");
        let updated = edit(&files, &change).unwrap();
        let config = &patches(&updated[0]).unwrap()[0]["config"];
        let model = &config["providers"]["demo-api"]["models"][1];
        assert_eq!(
            model["compat"]["supportsDeveloperRole"].as_bool(),
            Some(false)
        );

        change.protocol = "anthropic-messages".into();
        assert!(edit(&files, &change).unwrap_err().contains("协议兼容"));
        change.models = vec!["large".into()];
        assert!(edit(&files, &change).is_ok());
        let route = PATCH.replace(
            "api: openai-completions",
            "api: openai-completions\n        compat: {supportsDeveloperRole: false}",
        );
        assert!(edit(&snapshot(&route, KEYS), &change).is_err());
    }

    #[test]
    fn rejects_shadowed_dynamic_duplicate_and_invalid_inputs() {
        let mut files = snapshot(PATCH, KEYS);
        files[2] = "- id: llm-pi-ai\n  config: {}\n".into();
        assert!(edit(&files, &request("update")).is_err());
        for profile in [
            PATCH.replace("other: keep", "other: !!js |\n      getSettings()"),
            PATCH.replace("other: keep", "other: &alias keep"),
            format!("{PATCH}- id: llm-pi-ai\n"),
            "- id: llm-pi-ai\n  config: {providers: []}\n".to_owned(),
        ] {
            assert!(edit(&snapshot(&profile, KEYS), &request("update")).is_err());
        }
        for bad_keys in [
            "version: 2",
            "version: 1\nrefs: []",
            "refs: [private-secret",
        ] {
            let error = edit(&snapshot("", bad_keys), &request("create")).unwrap_err();
            assert!(!error.contains("private-secret"));
        }
        for id in ["deepseek-official", "deepseek-account", "A_B", "a--b", "a-"] {
            let mut change = request("create");
            change.id = id.into();
            assert!(edit(&snapshot("", ""), &change).is_err());
        }
    }

    #[test]
    fn headless_requires_explicit_store_and_preserves_other_profile_settings() {
        let mut files = snapshot("", "version: 1\nrefs: null");
        files[3] = "headless".into();
        assert!(edit(&files, &request("create"))
            .unwrap_err()
            .contains("credentials"));
        files[0] = "- id: credentials\n  disabled: false\n".into();
        let next = edit(&files, &request("create")).unwrap();
        assert!(next[0].starts_with(&files[0]));
        assert_eq!(next[2..], files[2..]);
        assert!(list(&next).unwrap()[0].has_key);
        files[2] = "- id: credentials\n  disabled: true\n".into();
        assert!(edit(&files, &request("create")).is_err());
    }
}
