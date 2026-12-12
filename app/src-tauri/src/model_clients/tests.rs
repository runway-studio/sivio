use super::*;
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt;

fn request(client: Client) -> Edit {
    Edit {
        id: "example".into(),
        name: "Example".into(),
        endpoint: "https://models.example.test/v1".into(),
        protocol: match client {
            Client::Agy => "gemini",
            Client::Kimi => "openai",
            _ => "openai-completions",
        }
        .into(),
        models: vec!["example-large".into()],
        api_key: "dummy-secret".into(),
        action: "create".into(),
    }
}

fn target(dir: &Path, client: Client) -> Target {
    let paths = if client == Client::Dsh {
        vec![
            dir.join("profile/cordis.patch.yml"),
            dir.join(".credentials.yaml"),
            dir.join("cordis.patch.yml"),
        ]
    } else if client == Client::Copilot {
        vec![dir.join("providers.json"), dir.join("settings.json")]
    } else {
        vec![dir.join("config")]
    };
    Target {
        client,
        profile: "desktop".into(),
        paths,
    }
}
fn state(target: &Target) -> Catalog {
    target.catalog(&target.load().unwrap()).unwrap()
}

#[test]
fn six_clients_support_isolated_round_trips_and_protect_credentials() {
    for client in [
        Client::Dsh,
        Client::Kimi,
        Client::Omp,
        Client::Agy,
        Client::Workbuddy,
        Client::Copilot,
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let t = target(tmp.path(), client);
        let original = state(&t);
        assert!(!original.exists);
        let mut req = request(client);
        let first = t
            .apply(&original.revision, &req)
            .unwrap_or_else(|e| panic!("{client:?}: {e}"));
        assert!(first.connections[0].has_key, "{client:?}");
        assert!(!serde_json::to_string(&first)
            .unwrap()
            .contains("dummy-secret"));
        assert_eq!(
            fs::metadata(&t.paths[0]).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(t.apply(&first.revision, &req).is_err());
        req.action = "update".into();
        req.api_key.clear();
        req.models = vec!["example-small".into()];
        assert!(t.apply(&original.revision, &req).is_err());
        let second = t
            .apply(&first.revision, &req)
            .unwrap_or_else(|e| panic!("{client:?}: {e}"));
        assert_eq!(second.connections[0].models, req.models);
        assert!(second.connections[0].has_key);
        req.endpoint = "https://other.example.test".into();
        assert!(t.apply(&second.revision, &req).is_err());
        req.action = "remove".into();
        assert!(t
            .apply(&second.revision, &req)
            .unwrap()
            .connections
            .is_empty());
    }
}

#[test]
fn workbuddy_keeps_unowned_rows_and_respects_allowlist() {
    let old = json!({"other":true,"availableModels":["native"],"models":[{"id":"native","url":"https://example.test","apiKey":"private"}]});
    let mut req = request(Client::Workbuddy);
    req.models.push("native".into());
    assert!(json_clients::edit(Client::Workbuddy, &old.to_string(), &req).is_err());
    req.models.pop();
    let raw = json_clients::edit(Client::Workbuddy, &old.to_string(), &req).unwrap();
    let v: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(v["availableModels"], json!(["native", "example-large"]));
    assert_eq!(v["models"][0], old["models"][0]);
    assert!(json_clients::list(Client::Workbuddy, &raw).unwrap()[0].read_only);
    req.action = "remove".into();
    let removed = json_clients::edit(Client::Workbuddy, &raw, &req).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&removed).unwrap(), old);
}

#[test]
fn copilot_preserves_provider_and_model_extras_and_other_providers() {
    let old = json!({"version":1,"providers":[{"name":"other","baseUrl":"https://other.example.test"},{"name":"example","baseUrl":"https://models.example.test/v1","apiKey":"private"}],"models":[{"provider":"example","id":"example-large","maxPromptTokens":8192},{"provider":"other","id":"example-large"}]});
    let mut req = request(Client::Copilot);
    req.action = "update".into();
    req.api_key.clear();
    req.protocol = "openai-responses".into();
    let raw = json_clients::edit(Client::Copilot, &old.to_string(), &req).unwrap();
    let v: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(v["providers"][1]["wireApi"], "responses");
    assert_eq!(v["providers"][1]["apiKey"], "private");
    assert_eq!(v["providers"][0], old["providers"][0]);
    assert_eq!(v["models"][0]["maxPromptTokens"], 8192);
    assert_eq!(v["version"], 1);
}

#[test]
fn copilot_never_drops_the_active_model_or_writes_settings() {
    let tmp = tempfile::tempdir().unwrap();
    let t = target(tmp.path(), Client::Copilot);
    let mut req = request(Client::Copilot);
    let created = t.apply(&state(&t).revision, &req).unwrap();
    assert!(!t.paths[1].exists());
    let settings = r#"{"model":"example/example-large","other":1}"#;
    fs::write(&t.paths[1], settings).unwrap();
    let old = fs::read(&t.paths[0]).unwrap();
    req.action = "remove".into();
    assert!(matches!(t.apply(&created.revision, &req),Err(e) if e == CHANGED));
    let rev = state(&t).revision;
    assert!(matches!(t.apply(&rev, &req),Err(e) if e.contains("/model")));
    req.action = "update".into();
    req.models = vec!["another".into()];
    assert!(matches!(t.apply(&rev, &req),Err(e) if e.contains("/model")));
    assert_eq!(fs::read(&t.paths[0]).unwrap(), old);
    req.models.push("example-large".into());
    t.apply(&rev, &req).unwrap();
    assert_eq!(fs::read_to_string(&t.paths[1]).unwrap(), settings);
}

#[test]
fn rejects_links_malformed_content_and_sensitive_urls() {
    let tmp = tempfile::tempdir().unwrap();
    let t = target(tmp.path(), Client::Copilot);
    let file = &t.paths[0];
    fs::write(file, "broken").unwrap();
    assert!(t.catalog(&t.load().unwrap()).is_err());
    fs::write(file,r#"{"providers":[{"name":"private","baseUrl":"https://test.example/v1?token=private-part"}]}"#).unwrap();
    let data = state(&t);
    assert!(data.connections[0].read_only);
    assert!(!serde_json::to_string(&data)
        .unwrap()
        .contains("private-part"));
    let link = tmp.path().join("alias");
    std::os::unix::fs::symlink(file, &link).unwrap();
    assert!(read(&link).is_err());
    assert!(write(&link, None, "").is_err());
    assert!(read(file).unwrap().unwrap().contains("private-part"));
    assert!(!valid_id("../path"));
    assert!(Target::resolve(Client::Dsh, "../../".into()).is_err());
}
