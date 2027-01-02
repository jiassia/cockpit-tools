use super::*;
use crate::commands::codex_pelican::codex_pelican_monitor_history;
use crate::models::codex::{CodexAccount, CodexTokens};
use axum::{extract::State, routing::post, Json, Router};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

const MODEL: &str = "gpt-6.3-astra";
type Requests = Arc<Mutex<Vec<Value>>>;

async fn upstream(
    State(requests): State<Requests>,
    Json(body): Json<Value>,
) -> impl axum::response::IntoResponse {
    let prompt = body["input"][0]["content"][0]["text"].as_str().unwrap();
    let sample = prompt.strip_prefix("sample-");
    let text = if sample.is_some() {
        (1..=310)
            .map(|n| n.to_string())
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        "[165,104,3]".into()
    };
    let mut response = json!({
        "id": format!("resp_{}", sample.unwrap_or("reasoning")),
        "status":"completed", "model":MODEL,
        "output":[{"type":"message","content":[{"type":"output_text","text":text}]}],
        "usage":{"input_tokens":5,"output_tokens":1,"total_tokens":6}
    });
    if sample != Some("2") {
        response["top_p"] = json!(if sample == Some("0") { 1.0 } else { 0.98 });
    }
    let delay = sample == Some("0");
    requests.lock().unwrap().push(body);
    if delay {
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    let event = json!({"type":"response.completed","response":response});
    (
        [("content-type", "text/event-stream")],
        format!("data: {event}\n\n"),
    )
}

fn save_account(id: &str, name: &str) {
    let account = CodexAccount::new(
        id.into(),
        format!("{name}@example.invalid"),
        CodexTokens {
            id_token: String::new(),
            access_token: "fixture".into(),
            refresh_token: None,
        },
    );
    codex_account::save_account(&account).unwrap();
}

async fn claim_fixture(id: &str, mode: Mode, at: i64) -> Schedule {
    save_account(id, "initial");
    let settings = Settings {
        account_id: id.into(),
        enabled: true,
        interval_minutes: 5,
        model: MODEL.into(),
        effort: "high".into(),
        options: Options {
            mode,
            exclude_auto_switch: true,
            pause_api: true,
            ..Options::default()
        },
    };
    database(move |db| {
        set_at(db, &settings, at)?;
        let Next::Run(job) = claim(db, at)? else {
            panic!("not due")
        };
        assert_eq!(job.settings, settings);
        Ok(job)
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn top_p_scheduled_http_rounds() {
    let Some(_root) = crate::modules::account_storage_tests::isolated_data(concat!(
        module_path!(),
        "::top_p_scheduled_http_rounds"
    )) else {
        return;
    };
    let requests = Requests::default();
    let app = Router::new()
        .route("/responses", post(upstream))
        .with_state(requests.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/responses", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = url.as_str();
    // Choose the existing fixed-answer challenge and stay inside the history retention period.
    let at = now() / 11 * 11;
    for (id, mode, count) in [
        ("reasoning", Mode::Reasoning, 1),
        ("fingerprint", Mode::Fingerprint, 3),
        ("both", Mode::Both, 4),
    ] {
        let job = claim_fixture(id, mode, at).await;
        let result = observe_with(
            &job.settings,
            at,
            |prompt| async move { codex_local_access::pelican_fixture(url, &prompt).await },
            async { Ok(fingerprint::scheduled_fixture(url).await) },
        )
        .await;
        assert!(commit_observation(job, result, at).await.unwrap().is_none());
        let page = codex_pelican_monitor_history(id.into(), None)
            .await
            .unwrap();
        assert_eq!(page.items.len(), 1);
        let item = &page.items[0];
        assert_eq!(item.status, "normal");
        assert_eq!(item.score, (mode != Mode::Fingerprint).then_some(3));
        assert_eq!(
            item.fingerprint.as_ref().and_then(|fp| fp.probability),
            (mode != Mode::Reasoning).then_some(0.75)
        );
        let top_p = &json!(item)["topP"];
        if mode != Mode::Fingerprint {
            assert_eq!(top_p["reasoning"]["observed"], 0.98);
            assert_eq!(top_p["reasoning"]["status"], "drift");
        } else {
            assert!(top_p.get("reasoning").is_none());
        }
        if mode != Mode::Reasoning {
            let samples = top_p["fingerprint"].as_array().unwrap();
            assert_eq!(samples.len(), 3);
            assert_eq!(samples[0]["observed"], 1.0);
            assert_eq!(samples[1]["observed"], 0.98);
            assert_eq!(samples[1]["status"], "observed");
            assert!(samples[2].is_null());
        } else {
            assert!(top_p.get("fingerprint").is_none());
        }
        let state = list()
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.settings.account_id == id)
            .unwrap();
        assert_eq!(state.next_at, at + 300_000);
        assert_eq!(state.fingerprint_streak, 0);
        assert!(!state.confirmed && !state.auto_excluded && state.api_action.is_none());
        let mut sent = requests.lock().unwrap();
        assert_eq!(sent.len(), count, "{mode:?}");
        for body in sent.drain(..) {
            assert!(body.get("top_p").is_none());
            assert_eq!(body["model"], MODEL);
            assert_eq!(body["stream"], true);
            assert_eq!(body["store"], false);
            assert_eq!(body["reasoning"]["effort"], "high");
        }
    }
    server.abort();
}

#[tokio::test]
async fn top_p_partial_samples_require_the_original_identity_and_current_schedule() {
    let Some(_root) = crate::modules::account_storage_tests::isolated_data(concat!(
        module_path!(),
        "::top_p_partial_samples_require_the_original_identity_and_current_schedule"
    )) else {
        return;
    };
    let at = now();
    for id in ["superseded", "partial", "replaced", "empty"] {
        let job = claim_fixture(id, Mode::Both, at).await;
        let identity = current_identity(id);
        assert!(identity.is_some());
        let value: Option<TopPObservation> = (id != "empty").then(|| {
            serde_json::from_value(json!({
                "source":"completed", "observed":0.98, "status":"drift",
                "upstreamSet":false, "clientSet":false, "inherited":false, "reference":1.0
            }))
            .unwrap()
        });
        let mut reading = fingerprint::Reading::skipped("failed");
        reading.top_p_samples = vec![None, value, None];
        let round = RoundResult {
            reasoning: Observation::Scored(3),
            reasoning_top_p: value,
            reasoning_identity: identity.clone(),
            fingerprint: Some((reading, identity)),
        };
        if id == "replaced" {
            save_account(id, "new");
        } else if id == "superseded" {
            let next = database(move |db| claim(db, at + 300_000)).await.unwrap();
            assert!(matches!(next, Next::Run(new) if new.settings.account_id == id));
        }
        assert!(commit_observation(job, round, at).await.unwrap().is_none());
        let history = codex_pelican_monitor_history(id.into(), None)
            .await
            .unwrap();
        if id == "superseded" {
            assert!(history.items.is_empty());
            continue;
        }
        let item = &history.items[0];
        assert_eq!(item.fingerprint.as_ref().unwrap().status, "failed");
        if id == "partial" {
            let top_p = item.top_p.as_ref().unwrap();
            let samples = top_p.fingerprint.as_ref().unwrap();
            assert_eq!(top_p.reasoning.unwrap().observed, 0.98);
            assert_eq!(samples[1], top_p.reasoning);
            assert!(samples[0].is_none() && samples[2].is_none());
        } else {
            assert!(item.top_p.is_none());
            assert!(!encode(item).unwrap().contains("topP"));
        }
    }
}
