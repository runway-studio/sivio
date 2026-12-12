//! Restore only the active profile's choices. Missing providers can arrive after
//! the core is ready. Never prune the catalog or replace a service error here.
use super::{control_at, outbound, Catalog, ControlTarget, NetworkState, Runtime};
use anyhow::Context;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};
use tokio::time::{sleep_until, timeout_at, Instant};

/// Identify explicit switches and unpins before acquiring the write lock.
/// Route validation still runs in the controller for every request.
pub(super) fn manual_group(method: &str, path: &str) -> anyhow::Result<Option<String>> {
    if !matches!(method, "PUT" | "DELETE") {
        return Ok(None);
    }
    let path = path.split_once('?').map_or(path, |(path, _)| path);
    let Some(name) = path.strip_prefix("/proxies/") else {
        return Ok(None);
    };
    Ok(Some(
        percent_encoding::percent_decode_str(name)
            .decode_utf8()?
            .into_owned(),
    ))
}

/// Prepare a local copy only. An unpin removes just this group's saved intent.
pub(super) fn change_choice(
    catalog: &mut Catalog,
    id: &str,
    group: &str,
    node: Option<&str>,
) -> bool {
    if let Some(node) = node {
        let choices = catalog.selections.entry(id.into()).or_default();
        if choices.get(group).map(String::as_str) == Some(node) {
            return false;
        }
        choices.insert(group.into(), node.into());
        return true;
    }
    let Some(choices) = catalog.selections.get_mut(id) else {
        return false;
    };
    if choices.remove(group).is_none() {
        return false;
    }
    if choices.is_empty() {
        catalog.selections.remove(id);
    }
    true
}

/// Failover changes 'now' without changing the user's pin. A missing 'fixed'
/// on a pinnable group is ambiguous, so refuse the change before sending it.
pub(super) fn rollback_request(proxy: &Value) -> anyhow::Result<(&'static str, Option<Value>)> {
    let node = match proxy["type"].as_str() {
        Some("URLTest" | "Fallback") => match proxy["fixed"].as_str() {
            Some("") => return Ok(("DELETE", None)),
            fixed => fixed,
        },
        _ => proxy["now"].as_str().filter(|node| !node.is_empty()),
    }
    .context("Cannot determine the previous node selection; reload the group")?;
    Ok(("PUT", Some(json!({"name":node}))))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Issue {
    GroupMissing,
    NodeMissing,
    Automatic,
    ReadFailed,
    ApplyFailed,
    Available,
}

enum Action {
    Restored,
    Apply,
    Wait(Issue),
}

fn check(proxies: Option<&Map<String, Value>>, group: &str, node: &str) -> Action {
    let Some(proxies) = proxies else {
        return Action::Wait(Issue::ReadFailed);
    };
    let Some(proxy) = proxies.get(group) else {
        return Action::Wait(Issue::GroupMissing);
    };
    let Some(nodes) = proxy["all"].as_array() else {
        // A proxy with the old group name is not a selectable group.
        return Action::Wait(Issue::GroupMissing);
    };
    let now = proxy["now"].as_str();
    let selected = match proxy["type"].as_str() {
        // During failover 'now' may differ from the pinned node.
        Some("URLTest" | "Fallback") => match proxy["fixed"].as_str() {
            Some(fixed) => Some(fixed),
            None => return Action::Wait(Issue::ReadFailed),
        },
        Some("Selector") | None => now,
        // Older imports included 'now' even for groups without manual selection.
        _ if now == Some(node) => return Action::Restored,
        _ => return Action::Wait(Issue::Automatic),
    };
    if !nodes.iter().any(|name| name.as_str() == Some(node)) {
        Action::Wait(Issue::NodeMissing)
    } else if selected == Some(node) {
        Action::Restored
    } else {
        Action::Apply
    }
}

#[derive(Default)]
pub(super) struct Restore {
    choices: BTreeMap<String, String>,
    issues: BTreeMap<String, Issue>,
    // A transport error does not tell us whether the core committed a PUT.
    // Reconcile using reads, never queue a second mutation for that group.
    unconfirmed: BTreeSet<String>,
}

impl Restore {
    pub(super) fn new(catalog: &Catalog, id: &str) -> Self {
        let mut restore = Self::default();
        if catalog.settings.mode != "direct" {
            if let Some(choices) = catalog.selections.get(id) {
                restore.choices = choices.clone();
                restore
                    .choices
                    .retain(|group, node| !group.is_empty() && !node.is_empty());
            }
        }
        restore
    }

    pub(super) fn is_pending(&self) -> bool {
        self.choices.len() > self.issues.len()
    }

    pub(super) fn issues(&self) -> &BTreeMap<String, Issue> {
        &self.issues
    }

    pub(super) fn confirm(&mut self, group: &str) {
        self.choices.remove(group);
        self.issues.remove(group);
        self.unconfirmed.remove(group);
    }

    // Each pass uses one snapshot for all remaining groups. Only expose an
    // issue after the startup grace period, never between provider refreshes.
    fn plan(&mut self, proxies: Option<&Map<String, Value>>, last: bool) -> Vec<String> {
        let mut writes = Vec::new();
        self.choices.retain(|group, node| {
            if self.issues.contains_key(group) {
                return true;
            }
            match check(proxies, group, node) {
                Action::Restored => {
                    self.unconfirmed.remove(group);
                    return false;
                }
                Action::Apply if self.unconfirmed.contains(group) => {
                    if last {
                        self.issues.insert(group.clone(), Issue::ApplyFailed);
                    }
                }
                Action::Apply => writes.push(group.clone()),
                Action::Wait(reason) if last => {
                    self.issues.insert(group.clone(), reason);
                }
                Action::Wait(_) => {}
            }
            true
        });
        writes
    }

    fn applied(&mut self, group: &str, success: bool) {
        if success {
            self.confirm(group);
        } else {
            self.unconfirmed.insert(group.to_owned());
        }
    }

    fn finish(&mut self) {
        // No readback yet, or no time to dispatch the queued group. The next
        // regular snapshot can distinguish a failed PUT from a lost response.
        for group in self.choices.keys() {
            self.issues
                .entry(group.clone())
                .or_insert(Issue::ReadFailed);
        }
    }

    // Reuse regular proxy list reads. Once startup is over, a late provider
    // must not silently switch the connection underneath the user.
    pub(super) fn observe(&mut self, proxies: &Map<String, Value>) {
        self.issues.retain(|group, reason| {
            let Some(node) = self.choices.get(group) else {
                return false;
            };
            match check(Some(proxies), group, node) {
                Action::Restored => {
                    self.choices.remove(group);
                    self.unconfirmed.remove(group);
                    return false;
                }
                Action::Apply if self.unconfirmed.contains(group) => *reason = Issue::ApplyFailed,
                Action::Apply => *reason = Issue::Available,
                Action::Wait(next) => *reason = next,
            }
            true
        });
    }
}

fn current(runtime: &Runtime, id: &str, generation: u64) -> bool {
    runtime.phase == "running"
        && runtime.generation == generation
        && runtime.active.as_deref() == Some(id)
        && !crate::update_install::installing()
}

async fn apply_group(
    state: &NetworkState,
    id: &str,
    generation: u64,
    group: &str,
    deadline: Instant,
) -> bool {
    // Serialize mutations with stop, profile changes and manual switches. State
    // reads can continue even when the controller is slow to acknowledge a PUT.
    let Ok(_write) = timeout_at(deadline, state.write.lock()).await else {
        return false;
    };
    let (target, body) = {
        let Ok(runtime) = timeout_at(deadline, state.runtime.lock()).await else {
            return false;
        };
        if !current(&runtime, id, generation) || Instant::now() >= deadline {
            return false;
        }
        let Some(node) = runtime.selection_restore.choices.get(group) else {
            // A manual switch committed after the proxy list was read.
            return true;
        };
        (ControlTarget::from(&*runtime), json!({"name": node}))
    };
    let encoded = percent_encoding::utf8_percent_encode(group, percent_encoding::NON_ALPHANUMERIC);
    let path = format!("/proxies/{encoded}");
    // Let an already dispatched PUT finish under the transport's own timeout.
    // Cancelling the client future cannot cancel a write inside the helper.
    let success = control_at(&target, "PUT", &path, Some(body)).await.is_ok();
    let mut runtime = state.runtime.lock().await;
    if !current(&runtime, id, generation) {
        return false;
    }
    // A lost acknowledgement may still have changed the outbound route.
    outbound::invalidate_selection();
    runtime.selection_restore.applied(group, success);
    true
}

pub(super) fn schedule(state: NetworkState, id: String, generation: u64) {
    const READ_AT: [u64; 7] = [0, 2, 4, 8, 14, 22, 30];
    let started = Instant::now();
    let deadline = started + Duration::from_secs(32);
    tauri::async_runtime::spawn(async move {
        'startup: for (index, seconds) in READ_AT.into_iter().enumerate() {
            // Use a single startup window. Skip missed ticks instead of issuing
            // a burst of catch-up requests or extending the recovery period.
            sleep_until(started + Duration::from_secs(seconds)).await;
            if Instant::now() >= deadline {
                break;
            }
            if READ_AT
                .get(index + 1)
                .is_some_and(|&next| started.elapsed().as_secs() >= next)
            {
                continue;
            }
            let target = {
                let Ok(runtime) = timeout_at(deadline, state.runtime.lock()).await else {
                    break;
                };
                if !current(&runtime, &id, generation) || !runtime.selection_restore.is_pending() {
                    return;
                }
                ControlTarget::from(&*runtime)
            };
            let Ok(response) =
                timeout_at(deadline, control_at(&target, "GET", "/proxies", None)).await
            else {
                break;
            };
            let writes = {
                let mut runtime = state.runtime.lock().await;
                if !current(&runtime, &id, generation) {
                    return;
                }
                let proxies = response
                    .as_ref()
                    .ok()
                    .and_then(|v| v["proxies"].as_object());
                runtime
                    .selection_restore
                    .plan(proxies, index + 1 == READ_AT.len())
            };
            for group in writes {
                if !apply_group(&state, &id, generation, &group, deadline).await {
                    break 'startup;
                }
            }
            if !state.runtime.lock().await.selection_restore.is_pending() {
                return;
            }
        }
        let mut runtime = state.runtime.lock().await;
        if current(&runtime, &id, generation) {
            runtime.selection_restore.finish();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::network::snapshot;

    fn catalog(groups: &[&str]) -> Catalog {
        let mut catalog = Catalog::default();
        catalog.selections.insert(
            "active".into(),
            groups
                .iter()
                .map(|group| (group.to_string(), "saved".into()))
                .collect(),
        );
        catalog.selections.insert(
            "other".into(),
            BTreeMap::from([("unrelated".into(), "secret".into())]),
        );
        catalog
    }

    #[tokio::test]
    #[ignore = "requires the pinned macOS core and a private Unix socket"]
    async fn real_core_restores_present_groups_and_only_reports_the_missing_group() {
        use crate::network::{control, core_hash, digest};
        use std::{fs, path::Path, process::Stdio};
        let core = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../build/cache/mihomo/aarch64-apple-darwin/stable/mihomo");
        assert_eq!(
            digest(&fs::read(&core).unwrap()),
            core_hash("stable").unwrap()
        );
        let dir = tempfile::tempdir_in("/private/tmp").unwrap();
        let socket = dir.path().join("control.sock");
        fs::write(dir.path().join("config.yaml"), format!(r#"mixed-port: 0
external-controller-unix: {}
proxies:
  - {{name: saved, type: direct}}
proxy-groups:
  - {{name: '测试 + 1', type: select, proxies: [DIRECT, saved]}}
  - {{name: auto-test, type: url-test, proxies: [DIRECT, saved], url: 'http://127.0.0.1:1/204', interval: 86400, lazy: true}}
rules: ['MATCH,DIRECT']
"#, socket.display())).unwrap();
        let mut child = tokio::process::Command::new(core)
            .arg("-d")
            .arg(dir.path())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let state = NetworkState::default();
        {
            let mut runtime = state.runtime.lock().await;
            runtime.phase = "running".into();
            runtime.generation = 1;
            runtime.active = Some("active".into());
            runtime.socket = socket;
            runtime.selection_restore =
                Restore::new(&catalog(&["测试 + 1", "auto-test", "missing"]), "active");
        }
        // Start recovery immediately, including the first read racing core startup.
        schedule(state.clone(), "active".into(), 1);
        tokio::time::timeout(Duration::from_secs(40), async {
            while state.runtime.lock().await.selection_restore.is_pending() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        let runtime = state.runtime.lock().await;
        let proxies = control(&runtime, "GET", "/proxies", None).await.unwrap();
        assert_eq!(proxies["proxies"]["测试 + 1"]["now"], "saved");
        assert_eq!(proxies["proxies"]["auto-test"]["fixed"], "saved");
        assert_eq!(
            runtime.selection_restore.issues(),
            &BTreeMap::from([("missing".to_string(), Issue::GroupMissing)])
        );
        assert!(runtime.error.is_none());
        child.kill().await.unwrap();
    }

    #[test]
    fn mixed_groups_only_retry_unresolved_choices_without_changing_catalog_or_service_errors() {
        let catalog = catalog(&["ready", "missing", "stale", "readonly", "switch"]);
        let before = catalog.selections.clone();
        let mut runtime = Runtime {
            error: Some("Service needs attention".into()),
            selection_restore: Restore::new(&catalog, "active"),
            ..Default::default()
        };
        let proxies = json!({
            "ready":{"type":"Selector","all":["saved"],"now":"saved"},
            "stale":{"type":"Selector","all":["other"],"now":"other"},
            "readonly":{"type":"LoadBalance","all":["saved","other"],"now":"other"},
            "switch":{"type":"Selector","all":["saved","other"],"now":"other"}
        });
        let restore = &mut runtime.selection_restore;
        assert_eq!(restore.plan(proxies.as_object(), false), ["switch"]);
        restore.applied("switch", true);
        assert!(restore.issues().is_empty());
        assert!(restore.plan(proxies.as_object(), true).is_empty());
        assert!(!restore.is_pending());
        let status = snapshot(&runtime);
        assert_eq!(status["error"], "Service needs attention");
        assert_eq!(
            status["selectionIssues"],
            json!({
                "missing":"groupMissing","stale":"nodeMissing","readonly":"automatic"
            })
        );
        assert_eq!(catalog.selections, before);
    }

    #[test]
    fn delayed_provider_and_temporary_controller_errors_resolve_during_startup() {
        let mut restore = Restore::new(&catalog(&["group"]), "active");
        let empty = json!({"group":{"all":[]}});
        let ready = json!({"group":{"all":["other","saved"],"now":"other"}});
        assert!(restore.plan(None, false).is_empty());
        assert!(restore.plan(empty.as_object(), false).is_empty());
        assert_eq!(restore.plan(ready.as_object(), false), ["group"]);
        restore.applied("group", false);
        assert!(restore.issues().is_empty());
        assert!(restore.plan(ready.as_object(), false).is_empty());
        let confirmed = json!({"group":{"all":["saved"],"now":"saved"}});
        assert!(restore.plan(confirmed.as_object(), true).is_empty());
        assert!(restore.issues().is_empty());
        assert!(!restore.is_pending());
    }

    #[test]
    fn late_list_refresh_reconciles_notices_without_another_write() {
        let mut restore = Restore::new(&catalog(&["group"]), "active");
        restore.plan(None, true);
        assert_eq!(restore.issues()["group"], Issue::ReadFailed);
        let ready = json!({"group":{"all":["other","saved"],"now":"other"}});
        restore.observe(ready.as_object().unwrap());
        assert_eq!(restore.issues()["group"], Issue::Available);
        assert!(!restore.is_pending());
        assert!(restore.plan(ready.as_object(), true).is_empty());
        let resolved = json!({"group":{"all":["saved"],"now":"saved"}});
        restore.observe(resolved.as_object().unwrap());
        assert!(restore.issues().is_empty());
    }

    #[test]
    fn fixed_selection_wins_over_failover_and_apply_failure_stays_actionable() {
        let mut restore = Restore::new(&catalog(&["pinned", "unpinned"]), "active");
        let proxies = json!({
            "pinned":{"type":"URLTest","all":["saved","other"],"fixed":"saved","now":"other"},
            "unpinned":{"type":"Fallback","all":["saved","other"],"fixed":"","now":"saved"}
        });
        assert_eq!(restore.plan(proxies.as_object(), true), ["unpinned"]);
        restore.applied("unpinned", false);
        restore.finish();
        assert_eq!(restore.issues()["unpinned"], Issue::ReadFailed);
        restore.observe(proxies.as_object().unwrap());
        assert_eq!(restore.issues()["unpinned"], Issue::ApplyFailed);
        restore.confirm("unpinned");
        assert!(restore.issues().is_empty());
    }

    #[test]
    fn dashboard_switch_and_unpin_cancel_matching_group_only() {
        for (method, path) in [
            ("PUT", "/proxies/Group%20%3F?refresh=true"),
            ("DELETE", "/proxies/Group%20%3F"),
        ] {
            let mut restore = Restore::new(&catalog(&["Group ?", "other"]), "active");
            restore.plan(None, true);
            let group = manual_group(method, path).unwrap().unwrap();
            restore.confirm(&group);
            assert_eq!(
                restore.issues(),
                &BTreeMap::from([("other".into(), Issue::ReadFailed)])
            );
        }
        assert!(manual_group("GET", "/proxies/Group").unwrap().is_none());
        assert!(manual_group("PUT", "/providers/proxies/Group")
            .unwrap()
            .is_none());
        assert!(manual_group("PUT", "/proxies/%ff").is_err());
    }

    #[test]
    fn manual_commit_cancels_queued_write_and_retries_only_for_that_group() {
        let mut restore = Restore::new(&catalog(&["first", "second"]), "active");
        let proxies = json!({
            "first":{"all":["saved","manual"],"now":"manual"},
            "second":{"all":["saved","other"],"now":"other"}
        });
        let queued = restore.plan(proxies.as_object(), false);
        assert_eq!(queued, ["first", "second"]);
        restore.confirm("first");
        assert!(!restore.choices.contains_key(&queued[0]));
        assert_eq!(restore.plan(proxies.as_object(), true), ["second"]);
    }

    #[test]
    fn rollback_restores_the_pin_or_unpins_instead_of_forcing_the_failover_node() {
        for kind in ["URLTest", "Fallback"] {
            let pinned = json!({"type":kind, "fixed":"pin", "now":"other"});
            let automatic = json!({"type":kind, "fixed":"", "now":"other"});
            assert_eq!(
                rollback_request(&pinned).unwrap(),
                ("PUT", Some(json!({"name":"pin"})))
            );
            assert_eq!(rollback_request(&automatic).unwrap(), ("DELETE", None));
            assert!(rollback_request(&json!({"type":kind, "now":"other"})).is_err());
            let partial = json!({"g":{"type":kind, "now":"pin", "all":["pin"]}});
            assert!(matches!(
                check(partial.as_object(), "g", "pin"),
                Action::Wait(Issue::ReadFailed)
            ));
        }
        assert_eq!(
            rollback_request(&json!({"type":"Selector", "now":"selected"})).unwrap(),
            ("PUT", Some(json!({"name":"selected"})))
        );
    }

    #[test]
    fn unpin_clears_only_the_named_group_across_restarts() {
        let mut state = catalog(&["first", "second"]);
        let unrelated = state.selections["other"].clone();
        assert!(change_choice(&mut state, "active", "first", None));
        assert!(!change_choice(&mut state, "active", "first", None));
        let restore = Restore::new(&state, "active");
        assert_eq!(
            restore.choices,
            BTreeMap::from([("second".into(), "saved".into())])
        );
        assert!(change_choice(&mut state, "active", "second", None));
        assert!(!Restore::new(&state, "active").is_pending());
        assert_eq!(state.selections["other"], unrelated);
        assert!(change_choice(
            &mut state,
            "active",
            "second",
            Some("manual")
        ));
        assert!(!change_choice(
            &mut state,
            "active",
            "second",
            Some("manual")
        ));
        assert_eq!(state.selections["active"]["second"], "manual");
    }

    #[test]
    fn unacknowledged_put_is_never_replayed_and_needs_readback() {
        let mut restore = Restore::new(&catalog(&["slow", "waiting"]), "active");
        let unswitched = json!({"slow":{"all":["other","saved"],"now":"other"}});
        assert_eq!(restore.plan(unswitched.as_object(), false), ["slow"]);
        restore.applied("slow", false);
        assert!(restore.plan(None, false).is_empty());
        assert!(restore.plan(unswitched.as_object(), true).is_empty());
        assert_eq!(restore.issues()["slow"], Issue::ApplyFailed);
        restore.finish();
        assert_eq!(restore.issues()["waiting"], Issue::GroupMissing);
        let resolved = json!({"slow":{"all":["saved"],"now":"saved"}});
        restore.observe(resolved.as_object().unwrap());
        assert!(!restore.issues().contains_key("slow"));
        assert!(!restore.is_pending());
    }

    #[tokio::test]
    async fn slow_controller_keeps_runtime_readable_and_serializes_mutations() {
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let socket = dir.path().join("control.sock");
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let state = NetworkState::default();
        {
            let mut runtime = state.runtime.lock().await;
            runtime.phase = "running".into();
            runtime.active = Some("active".into());
            runtime.socket = socket;
            runtime.selection_restore = Restore::new(&catalog(&["slow"]), "active");
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        let controller = async {
            let (connection, _) = timeout_at(deadline, listener.accept())
                .await
                .unwrap()
                .unwrap();
            let mut runtime = state.runtime.try_lock().expect("runtime locked during PUT");
            assert!(state.write.try_lock().is_err());
            // Ignore a completion that belongs to another generation.
            runtime.generation += 1;
            drop(connection);
        };
        let (continued, ()) = tokio::join!(
            apply_group(&state, "active", 0, "slow", deadline),
            controller
        );
        assert!(!continued);
        assert!(state.write.try_lock().is_ok());
        let runtime = state.runtime.lock().await;
        assert!(runtime.selection_restore.unconfirmed.is_empty());
        assert!(runtime.selection_restore.is_pending());
    }

    #[tokio::test]
    async fn expired_budget_never_dispatches_a_queued_selection() {
        let state = NetworkState::default();
        let mut runtime = state.runtime.lock().await;
        runtime.phase = "running".into();
        runtime.active = Some("active".into());
        runtime.selection_restore = Restore::new(&catalog(&["waiting"]), "active");
        drop(runtime);
        assert!(!apply_group(&state, "active", 0, "waiting", Instant::now()).await);
        let mut runtime = state.runtime.lock().await;
        let restore = &mut runtime.selection_restore;
        assert!(restore.unconfirmed.is_empty());
        restore.finish();
        assert!(!restore.is_pending());
        assert_eq!(restore.issues()["waiting"], Issue::ReadFailed);
        let ready = json!({"waiting":{"all":["saved","other"],"now":"other"}});
        restore.observe(ready.as_object().unwrap());
        assert_eq!(restore.issues()["waiting"], Issue::Available);
    }

    #[test]
    fn direct_mode_stopped_core_new_profile_and_new_generation_skip_restore() {
        let mut catalog = catalog(&["group"]);
        catalog.settings.mode = "direct".into();
        assert!(!Restore::new(&catalog, "active").is_pending());
        let mut runtime = Runtime {
            phase: "running".into(),
            generation: 5,
            active: Some("active".into()),
            ..Default::default()
        };
        assert!(!current(&runtime, "active", 4));
        assert!(!current(&runtime, "other", 5));
        runtime.phase = "stopped".into();
        assert!(!current(&runtime, "active", 5));
    }
}
