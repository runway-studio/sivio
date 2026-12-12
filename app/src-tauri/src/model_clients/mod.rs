//! Client-owned connection files. These clients don't participate in Sivio's
//! proxy takeover, so they never use an existing proxy app's configuration.
mod dsh;
mod json_clients;
mod kimi;
mod launch;
mod omp;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{ErrorKind, Read},
    path::{Component, Path, PathBuf},
    sync::Mutex,
};

const LIMIT: usize = 2 * 1024 * 1024;
const CHANGED: &str = "配置已被修改，请先重新读取，核对后再保存。";
const INVALID: &str = "配置格式不受支持，请检查原文件。";
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Deserialize, Copy, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Client {
    Dsh,
    Kimi,
    Omp,
    Copilot,
    Workbuddy,
    Agy,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Connection {
    id: String,
    name: String,
    endpoint: String,
    protocol: String,
    models: Vec<String>,
    has_key: bool,
    read_only: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Edit {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    endpoint: String,
    #[serde(default)]
    protocol: String,
    #[serde(default)]
    models: Vec<String>,
    #[serde(default)]
    api_key: String,
    action: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    location: String,
    exists: bool,
    revision: String,
    connections: Vec<Connection>,
}

struct Target {
    client: Client,
    profile: String,
    paths: Vec<PathBuf>,
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn valid_url(s: &str) -> bool {
    !s.contains(['?', '#', '@', '\\'])
        && !s.chars().any(char::is_whitespace)
        && url::Url::parse(s).is_ok_and(|u| {
            u.has_host()
                && matches!(u.scheme(), "http" | "https")
                && u.username().is_empty()
                && u.password().is_none()
        })
}

fn base(var: &str, default: PathBuf) -> PathBuf {
    std::env::var_os(var)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or(default)
}

impl Target {
    fn resolve(client: Client, profile: String) -> Result<Self, String> {
        let home = crate::config::get_home_dir();
        let paths = match client {
            Client::Dsh => {
                if !matches!(profile.as_str(), "desktop" | "web" | "acp" | "headless") {
                    return Err("请选择有效的 DeepSeek Harness 环境。".into());
                }
                let root = base("DSH_HOME", home.join(".dsh"));
                vec![
                    root.join("profiles")
                        .join(&profile)
                        .join("cordis.patch.yml"),
                    root.join(".credentials.yaml"),
                    root.join("cordis.patch.yml"),
                ]
            }
            Client::Kimi => {
                vec![base("KIMI_CODE_HOME", home.join(".kimi-code")).join("config.toml")]
            }
            Client::Omp => {
                let name = std::env::var("OMP_PROFILE")
                    .or_else(|_| std::env::var("PI_PROFILE"))
                    .unwrap_or_default();
                let root = std::env::var("PI_CONFIG_DIR")
                    .ok()
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| ".omp".into());
                let root = home.join(root.trim_start_matches('/'));
                let dir = match name.trim() {
                    "" | "default" => {
                        let inherited = base("PI_CODING_AGENT_DIR", root.join("agent"));
                        let prev = std::env::var("PI_PROFILE").unwrap_or_default();
                        if !prev.is_empty()
                            && inherited == root.join("profiles").join(prev).join("agent")
                        {
                            root.join("agent")
                        } else {
                            inherited
                        }
                    }
                    x if (1..=64).contains(&x.len())
                        && x.as_bytes()[0].is_ascii_alphanumeric()
                        && !x.ends_with('.')
                        && x.bytes().all(|b| {
                            b.is_ascii_lowercase()
                                || b.is_ascii_digit()
                                || matches!(b, b'-' | b'_' | b'.')
                        }) =>
                    {
                        root.join("profiles").join(x).join("agent")
                    }
                    _ => return Err("无法识别 Oh My Pi 环境名。".into()),
                };
                let primary = dir.join("models.yml");
                let alt = dir.join("models.yaml");
                if !primary.exists() && !alt.exists() && dir.join("models.json").exists() {
                    return Err("请先在 Oh My Pi 中迁移旧版 models.json。".into());
                }
                vec![if !primary.exists() && alt.exists() {
                    alt
                } else {
                    primary
                }]
            }
            Client::Copilot => {
                let dir = base("COPILOT_HOME", home.join(".copilot"));
                vec![
                    base("COPILOT_PROVIDERS_CONFIG", dir.join("providers.json")),
                    dir.join("settings.json"),
                ]
            }
            Client::Workbuddy => {
                vec![base("WORKBUDDY_CONFIG_DIR", home.join(".workbuddy")).join("models.json")]
            }
            Client::Agy => {
                vec![crate::config::get_app_config_dir().join("antigravity/providers.json")]
            }
        };
        Ok(Self {
            client,
            paths,
            profile,
        })
    }

    fn load(&self) -> Result<Vec<Option<String>>, String> {
        self.paths.iter().map(|path| read(path)).collect()
    }
    fn texts(&self, raw: &[Option<String>]) -> Vec<String> {
        let mut files: Vec<_> = raw.iter().map(|v| v.clone().unwrap_or_default()).collect();
        if self.client == Client::Dsh {
            files.push(self.profile.clone());
        }
        files
    }
    fn list(&self, files: &[String]) -> Result<Vec<Connection>, String> {
        let mut entries = match self.client {
            Client::Dsh => dsh::list(files),
            Client::Kimi => kimi::list(files),
            Client::Omp => omp::list(files),
            other => json_clients::list(other, &files[0]),
        }?;
        let mut ids = HashSet::new();
        for row in &mut entries {
            if !ids.insert(row.id.clone()) {
                return Err("配置中有重复的供应商 ID，请先在客户端中处理。".into());
            }
            if !valid_id(&row.id) {
                row.read_only = true;
            }
            if !valid_url(&row.endpoint) {
                row.endpoint.clear();
                row.read_only = true;
            }
        }
        Ok(entries)
    }
    fn catalog(&self, raw: &[Option<String>]) -> Result<Catalog, String> {
        let mut hash = Sha256::new();
        for (path, file) in self.paths.iter().zip(raw) {
            hash.update(path.as_os_str().as_encoded_bytes());
            hash.update([0, file.is_some() as u8]);
            hash.update(file.as_deref().unwrap_or_default().as_bytes());
            hash.update([0]);
        }
        let location = self.paths[0]
            .strip_prefix(crate::config::get_home_dir())
            .map(|p| format!("~/{}", p.display()))
            .unwrap_or_else(|_| self.paths[0].display().to_string());
        Ok(Catalog {
            location,
            exists: raw[0].is_some(),
            revision: format!("{:x}", hash.finalize()),
            connections: self.list(&self.texts(raw))?,
        })
    }
    fn apply(&self, revision: &str, change: &Edit) -> Result<Catalog, String> {
        let raw = self.load()?;
        let before = self.catalog(&raw)?;
        if before.revision != revision {
            return Err(CHANGED.into());
        }
        validate_edit(&before, change)?;
        let files = self.texts(&raw);
        let edited = match self.client {
            Client::Dsh => dsh::edit(&files, change)?,
            Client::Kimi => kimi::edit(&files, change)?,
            Client::Omp => omp::edit(&files, change)?,
            Client::Copilot => {
                // Copilot stores the active provider/model separately. Include
                // settings in the revision but leave its content untouched.
                let settings = json_clients::parse(&files[1])?;
                if let Some((provider, model)) = settings
                    .get("model")
                    .and_then(serde_json::Value::as_str)
                    .and_then(|selected| selected.trim().split_once('/'))
                {
                    if change.action != "create"
                        && provider == change.id
                        && (change.action == "remove"
                            || !change.models.iter().any(|id| id == model))
                    {
                        return Err("不能移除 Copilot CLI 正在使用的默认模型。请先用 /model 切换模型，然后重新读取。".into());
                    }
                }
                vec![
                    json_clients::edit(self.client, &files[0], change)?,
                    files[1].clone(),
                ]
            }
            other => vec![json_clients::edit(other, &files[0], change)?],
        };
        if files.len() != edited.len() || files.get(2..) != edited.get(2..) {
            return Err(INVALID.into());
        }
        // Validate the resulting catalog before touching the first file.
        let next = self.list(&edited)?;
        let row = next.iter().find(|v| v.id == change.id);
        if row.is_some() != (change.action != "remove") || row.is_some_and(|v| v.read_only) {
            return Err("修改后的连接无法确认，未写入配置。".into());
        }
        if self.load()? != raw {
            return Err(CHANGED.into());
        }
        // DSH must see its new credential before the profile references it.
        let mut written: Vec<usize> = Vec::new();
        for i in (0..self.paths.len()).rev() {
            if files[i] == edited[i] {
                continue;
            }
            if let Err(err) = write(&self.paths[i], raw[i].as_deref(), &edited[i]) {
                for &j in written.iter().rev() {
                    let p = &self.paths[j];
                    let restored = match &raw[j] {
                        Some(original) => write(p, Some(&edited[j]), original),
                        None if read(p)?.as_deref() == Some(&edited[j]) => {
                            fs::remove_file(p).map_err(|_| CHANGED.to_owned())
                        }
                        None => Err(CHANGED.into()),
                    };
                    if restored.is_err() {
                        return Err(
                            "保存失败，凭据文件已变动，无法自动还原。请核对客户端配置。".into()
                        );
                    }
                }
                return Err(err);
            }
            written.push(i);
        }
        self.catalog(&self.load()?)
            .map_err(|_| "已写入，请重新读取并核对配置。".to_string())
    }
}

fn validate_edit(before: &Catalog, edit: &Edit) -> Result<(), String> {
    let entry = before.connections.iter().find(|c| c.id == edit.id);
    if !valid_id(&edit.id) {
        return Err("供应商 ID 需以字母或数字开头，只能包含英文字母、数字、下划线和短横线，最多 64 个字符。".into());
    }
    match (edit.action.as_str(), entry) {
        ("create", None) => {}
        ("create", Some(_)) => return Err("此供应商 ID 已存在。".into()),
        ("update" | "remove", Some(c)) if !c.read_only => {
            if edit.action == "remove" {
                return Ok(());
            }
            if c.has_key && edit.api_key.is_empty() && c.endpoint != edit.endpoint {
                return Err("变更接口地址时，请重新输入对应的 API Key。".into());
            }
        }
        _ => return Err("该连接不存在或由客户端管理，无法在此修改。".into()),
    }
    if edit.endpoint.len() > 2048 || !valid_url(&edit.endpoint) {
        return Err("请输入有效的 HTTP 或 HTTPS 接口地址，不含账号、查询参数或片段。".into());
    }
    if edit.models.is_empty()
        || edit.models.len() > 128
        || edit.models.iter().collect::<HashSet<_>>().len() != edit.models.len()
        || edit.models.iter().any(|m| {
            m.trim().is_empty() || m != m.trim() || m.len() > 256 || m.chars().any(char::is_control)
        })
    {
        return Err("请输入 1 至 128 个不重复的模型名。".into());
    }
    if edit.name.len() > 160
        || edit.name.chars().any(char::is_control)
        || edit.api_key.len() > 8192
        || edit.api_key.chars().any(char::is_control)
        || edit.api_key.trim() != edit.api_key
    {
        return Err("请检查名称和 API Key，去掉换行与多余空格。".into());
    }
    Ok(())
}

fn read(path: &Path) -> Result<Option<String>, String> {
    if !path.is_absolute()
        || path.components().any(|c| c == Component::ParentDir)
        || crate::private_storage::reject_link(path).is_err()
    {
        return Err("配置路径含符号链接或无效目录，已停止读写。".into());
    }
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Ok(m) if m.is_file() && m.len() <= LIMIT as u64 => {}
        _ => return Err("配置文件不可读或超过 2 MB。".into()),
    }
    let mut text = String::new();
    fs::File::open(path)
        .map_err(|_| "无法读取配置文件。")?
        .take(LIMIT as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|_| "请检查配置的编码和读取权限。")?;
    if text.len() > LIMIT {
        return Err("配置文件超过 2 MB。".into());
    }
    Ok(Some(text))
}

fn write(path: &Path, expected: Option<&str>, data: &str) -> Result<(), String> {
    if data.len() > LIMIT {
        return Err("生成的配置超过 2 MB。".into());
    }
    if read(path)?.as_deref() != expected {
        return Err(CHANGED.into());
    }
    if let Some(original) = expected {
        return crate::config::compare_and_write_private(path, original, data.as_bytes())
            .map_err(|_| "配置已变化或无法写入，请重新读取。".into());
    }
    let dir = path.parent().ok_or(INVALID)?;
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        .map_err(|_| "无法创建配置目录。")?;
    let mut f = tempfile::NamedTempFile::new_in(dir).map_err(|_| "无法暂存配置。")?;
    use std::io::Write;
    f.write_all(data.as_bytes())
        .and_then(|_| f.as_file().sync_all())
        .map_err(|_| "配置写入失败。")?;
    f.persist_noclobber(path)
        .map_err(|_| "无法创建配置，请检查权限并重新读取。")?;
    Ok(())
}

async fn run<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(move || {
        let _lock = LOCK.lock().map_err(|_| "配置锁不可用。")?;
        if crate::update_install::installing() {
            return Err("正在安装更新，请稍后重试。".into());
        }
        f()
    })
    .await
    .map_err(|_| "模型连接操作失败。".to_owned())?
}

#[tauri::command]
pub async fn read_client_connections(client: Client, profile: String) -> Result<Catalog, String> {
    run(move || {
        let target = Target::resolve(client, profile)?;
        target.catalog(&target.load()?)
    })
    .await
}
#[tauri::command]
pub async fn edit_client_connection(
    client: Client,
    profile: String,
    revision: String,
    edit: Edit,
) -> Result<Catalog, String> {
    run(move || Target::resolve(client, profile)?.apply(&revision, &edit)).await
}
#[tauri::command]
pub async fn launch_client_connection(
    client: Client,
    id: Option<String>,
    revision: String,
) -> Result<(), String> {
    run(move || launch::start(client, id, revision)).await
}

#[cfg(test)]
mod tests;
