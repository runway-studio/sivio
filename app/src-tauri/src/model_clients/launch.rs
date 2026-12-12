//! Use the client's own login for the normal CLI. A custom agy profile has its
//! own settings tree. No credentials appear in commands or terminal scripts.
use super::{json_clients, read, valid_id, write, Client, Target, CHANGED, INVALID, LIMIT};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::path::Path;

fn quoted(path: &Path) -> Result<String, String> {
    let value = path
        .to_str()
        .filter(|s| !s.chars().any(char::is_control))
        .ok_or(INVALID)?;
    Ok(format!("'{}'", value.replace('\'', "'\"'\"'")))
}

fn custom_command(path: &Path, id: &str, model: &str, providers: &str) -> Result<String, String> {
    if !valid_id(id) {
        return Err(INVALID.into());
    }
    let dir = path.parent().ok_or(INVALID)?.join("profiles").join(id);
    let settings = dir.join("antigravity-cli/settings.json");
    let original = read(&settings)?;
    let mut value = match &original {
        None => json!({}),
        Some(s) if s.trim().is_empty() => return Err(INVALID.into()),
        Some(s) => json_clients::parse(s)?,
    };
    if ["modelProvider", "model"]
        .iter()
        .any(|key| value.get(key).is_some_and(|v| !v.is_string()))
    {
        return Err(INVALID.into());
    }
    value["modelProvider"] = json!("gemini");
    value["model"] = json!(model);
    let source = quoted(path)?;
    let profile = quoted(&dir)?;
    let settings_file = quoted(&settings)?;
    let next = value.to_string();
    write(&settings, original.as_deref(), &next)?;
    let providers_hash = format!("{:x}", Sha256::digest(providers));
    let settings_hash = format!("{:x}", Sha256::digest(&next));
    // The terminal may start much later. Read exactly one bounded snapshot and
    // verify it against the reviewed revision. The final dot keeps trailing
    // newlines intact in command substitution. sh's printf builtin pipes the
    // data to plutil without putting private fields in argv or a second file.
    Ok(format!(
        r#"(
set +x
set +a
unset SIVIO_PROVIDERS GEMINI_API_KEY GOOGLE_GEMINI_BASE_URL
SIVIO_PROVIDERS=$(/usr/bin/head -c {limit} {source} && printf '.') || exit 1
SIVIO_PROVIDERS=${{SIVIO_PROVIDERS%.}}
if [ "$(printf '%s' "$SIVIO_PROVIDERS" | /usr/bin/shasum -a 256)" != '{providers_hash}  -' ] ||
   [ "$(/usr/bin/shasum -a 256 < {settings_file})" != '{settings_hash}  -' ]; then
  printf '%s\n' '启动配置已变更或无法读取，请重新载入后再试。' >&2
  exit 1
fi
GEMINI_API_KEY=$(printf '%s' "$SIVIO_PROVIDERS" | /usr/bin/plutil -extract '{id}.apiKey' raw -expect string -o - -- -) || exit 1
GOOGLE_GEMINI_BASE_URL=$(printf '%s' "$SIVIO_PROVIDERS" | /usr/bin/plutil -extract '{id}.endpoint' raw -expect string -o - -- -) || exit 1
unset SIVIO_PROVIDERS
test -n "$GEMINI_API_KEY" && test -n "$GOOGLE_GEMINI_BASE_URL" || exit 1
export GEMINI_API_KEY GOOGLE_GEMINI_BASE_URL
exec agy --gemini_dir={profile}
)"#,
        limit = LIMIT + 1
    ))
}

pub(super) fn start(client: Client, id: Option<String>, revision: String) -> Result<(), String> {
    let command = match (client, id) {
        (Client::Agy, None) => {
            "(unset GEMINI_API_KEY GOOGLE_GEMINI_BASE_URL; exec agy)".to_string()
        }
        (Client::Copilot, None) => "copilot".to_string(),
        (Client::Agy, Some(id)) => {
            let target = Target::resolve(client, String::new())?;
            let raw = target.load()?;
            let state = target.catalog(&raw)?;
            if revision != state.revision {
                return Err(CHANGED.into());
            }
            let row = state
                .connections
                .iter()
                .find(|x| x.id == id && !x.read_only)
                .ok_or(CHANGED)?;
            custom_command(
                &target.paths[0],
                &id,
                row.models.first().ok_or(INVALID)?,
                raw[0].as_deref().ok_or(CHANGED)?,
            )?
        }
        _ => return Err(INVALID.into()),
    };
    crate::commands::launch_terminal_running(&command, &format!("Sivio-{}", uuid::Uuid::new_v4()))
        .map_err(|_| "无法打开终端，请检查终端设置及命令行工具。".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    #[test]
    fn command_does_not_embed_private_data_or_untrusted_model() {
        let t = tempfile::tempdir().unwrap();
        let path = t.path().join("a'b").join("providers.json");
        let cmd = custom_command(&path, "example", "model 'quote'", "{}").unwrap();
        assert!(!cmd.contains("model 'quote'"));
        assert!(cmd.contains("plutil -extract 'example.apiKey'"));
        assert!(custom_command(&path, "../escape", "example", "{}").is_err());
        let p = path
            .parent()
            .unwrap()
            .join("profiles/example/antigravity-cli/settings.json");
        let value: Value = serde_json::from_str(&read(&p).unwrap().unwrap()).unwrap();
        assert_eq!(value["model"], "model 'quote'");
        let duplicate = r#"{"model":"first","model":"second"}"#;
        std::fs::write(&p, duplicate).unwrap();
        assert!(custom_command(&path, "example", "next", "{}").is_err());
        assert_eq!(read(&p).unwrap().as_deref(), Some(duplicate));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_plutil_reads_one_reviewed_snapshot_and_rejects_changes_before_launch() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::Command;
        let t = tempfile::tempdir().unwrap();
        let path = t.path().join("profile 'data'").join("providers.json");
        let stub = t.path().join("agy");
        // No installed client or user configuration is reachable via PATH.
        std::fs::write(
            &stub,
            r#"#!/bin/sh
test "$GEMINI_API_KEY" = "$EXPECTED" &&
test "$GOOGLE_GEMINI_BASE_URL" = "$EXPECTED_URL" &&
test -z "$SIVIO_PROVIDERS" &&
test "$#" = 1 &&
test "$1" = "--gemini_dir=$EXPECTED_DIR"
"#,
        )
        .unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o700)).unwrap();
        let key = "fixture ' $() & *";
        let endpoint = "https://example.test/models";
        for id in ["123", "a-b_c"] {
            let dir = path.parent().unwrap().join("profiles").join(id);
            let settings = dir.join("antigravity-cli/settings.json");
            let raw = json!({(id):{"apiKey":key,"endpoint":endpoint,"model":"test"}}).to_string()
                + "\n\n";
            write(&path, read(&path).unwrap().as_deref(), &raw).unwrap();
            let cmd = custom_command(&path, id, "test", &raw).unwrap();
            assert!(!cmd.contains(key));
            assert!(!cmd.contains(endpoint));
            let run = || {
                Command::new("/bin/sh")
                    .env_clear()
                    .env("PATH", t.path())
                    .env("EXPECTED", key)
                    .env("EXPECTED_URL", endpoint)
                    .env("EXPECTED_DIR", &dir)
                    .args(["-c", &cmd])
                    .output()
                    .unwrap()
            };
            let result = run();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            assert!(result.stdout.is_empty());
            std::fs::write(&path, raw.replace(endpoint, "https://changed.test")).unwrap();
            assert!(!run().status.success());
            std::fs::write(&path, &raw).unwrap();
            std::fs::write(&settings, "{}").unwrap();
            assert!(!run().status.success());
        }
    }
}
