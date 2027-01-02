//! Real loopback HTTP requests, including the host's SQLite diagnostics path.
use super::*;
use crate::modules::codex_top_p::{TopPSource, TopPStatus};
use axum::response::{IntoResponse, Response};

const MODEL: &str = "gpt-6.3-astra";

fn events() -> [Value; 3] {
    [
        json!({"type":"response.created","sequence_number":0,"response":{
            "id":"resp_demo_a","object":"response","status":"in_progress","model":MODEL,"top_p":0.98
        }}),
        json!({"type":"response.output_text.delta","sequence_number":1,"item_id":"msg_demo",
            "output_index":0,"content_index":0,"delta":"OK"}),
        json!({"type":"response.completed","sequence_number":2,"response":{
            "id":"resp_demo_a","object":"response","status":"completed","model":MODEL,"top_p":0.98,
            "output":[{"id":"msg_demo","type":"message","role":"assistant","status":"completed",
                "content":[{"type":"output_text","text":"OK","annotations":[]}]}],
            "usage":{"input_tokens":5,"output_tokens":1,"total_tokens":6}
        }}),
    ]
}

fn sse(events: &[Value], flush_last: bool) -> Response {
    let mut body = events
        .iter()
        .map(|event| format!("data: {event}"))
        .collect::<Vec<_>>()
        .join("\n\n");
    if flush_last {
        body.push_str("\n\n");
    }
    ([("content-type", "text/event-stream")], body).into_response()
}

async fn exchange(
    stream: bool,
    explicit: Option<Value>,
    replies: Vec<Response>,
) -> CodexLocalAccessRequestDetail {
    let (root, mut bridge, _) = fixture(None);
    set_owner_usable(&mut bridge);
    let mut backup = bridge.account_overrides["pool-a"].clone();
    backup.id = "pool-b".into();
    bridge.account_overrides.insert(backup.id.clone(), backup);
    bridge
        .collection_override
        .as_mut()
        .unwrap()
        .custom_routing_rules = serde_json::from_value(json!([
        {"accountId":"pool-a","priority":0,"weight":1,"isPreferred":true}
    ]))
    .unwrap();
    let expected_calls = replies.len();
    let mut gateway = start_owner_quota_http_with_replies(root.path(), bridge, replies).await;
    let mut body = json!({"model":MODEL,"input":"Reply OK","stream":stream});
    if let Some(value) = explicit {
        body["top_p"] = value;
    }
    let response = owner_quota_http_request(&gateway.client, &gateway.service, "")
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = response.status();
    let content_type = response.headers()["content-type"]
        .to_str()
        .unwrap()
        .to_owned();
    let text = response.text().await.unwrap();
    assert_eq!(status, 200, "{text}");
    let result: Value = if stream {
        assert!(content_type.starts_with("text/event-stream"));
        let received = text
            .lines()
            .filter_map(|line| line.strip_prefix("data:"))
            .map(str::trim)
            .filter(|line| *line != "[DONE]")
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            received
                .iter()
                .map(|event| event["type"].as_str().unwrap())
                .collect::<Vec<_>>(),
            [
                "response.created",
                "response.output_text.delta",
                "response.completed"
            ]
        );
        assert_eq!(received[1]["delta"], "OK");
        received[2]["response"].clone()
    } else {
        assert!(content_type.starts_with("application/json"));
        serde_json::from_str(&text).unwrap()
    };
    assert_eq!(result["status"], "completed");
    assert_eq!(result["output"][0]["content"][0]["text"], "OK");
    gateway
        .service
        .shutdown(Duration::from_secs(2))
        .await
        .unwrap();
    let calls = gateway.calls.lock().unwrap();
    let reports = gateway.host.reports.lock().unwrap();
    assert_eq!(calls.len(), expected_calls);
    assert_eq!(reports.len(), 1);
    let report = &reports[0];
    assert!(report.success);
    assert_eq!(report.status, 200);
    assert_eq!(report.account_id, calls.last().unwrap().0);
    for usage in [&result["usage"], report.usage.as_ref().unwrap()] {
        assert_eq!(usage["input_tokens"], 5);
        assert_eq!(usage["output_tokens"], 1);
        assert_eq!(usage["total_tokens"], 6);
    }
    let context = report.diagnostics.clone().unwrap();
    assert!(context.payloads.is_empty());
    assert_eq!(context.attempts.len(), expected_calls);
    for ((account, wire, compact), attempt) in calls.iter().zip(&context.attempts) {
        assert_eq!(account, &attempt.account_id);
        assert!(!compact);
        assert_eq!(wire["model"], MODEL);
        assert_eq!(wire["stream"], true);
        assert!(wire.get("top_p").is_none());
    }
    let detail = native_diagnostic_detail(context, false);
    let id = detail.request_id.clone();
    let db = Connection::open(root.path().join("diagnostics.sqlite")).unwrap();
    insert_request_diagnostic(&db, detail).unwrap();
    let stored = read_request_diagnostic(&db, &id).unwrap().unwrap();
    assert!(stored.payloads.is_empty());
    let serialized = serde_json::to_string(&stored).unwrap();
    for private in ["Reply OK", "fixture-primary-key", "msg_demo", "resp_demo_a"] {
        assert!(!serialized.contains(private));
    }
    stored
}

#[tokio::test]
async fn top_p_http_json_stream_and_aggregated_tail_preserve_usage() {
    let mut frames = events();
    let json = axum::Json(frames[2]["response"].clone()).into_response();
    let stream = sse(&frames, true);
    frames[2]["response"]
        .as_object_mut()
        .unwrap()
        .remove("top_p");
    for (reply, streaming, source) in [
        (json, false, "json"),
        (stream, true, "completed"),
        (sse(&frames, false), false, "created"),
    ] {
        let stored = exchange(streaming, None, vec![reply]).await;
        assert_eq!(stored.attempts[0].account_id, "pool-a");
        assert_eq!(
            serde_json::to_value(&stored.attempts[0]).unwrap()["topP"],
            json!({
                "observed":0.98,"source":source,"clientSet":false,"inherited":false,
                "upstreamSet":false,"reference":1.0,"status":"drift"
            })
        );
    }
}

#[tokio::test]
async fn top_p_http_explicit_value_and_null_removed_before_send() {
    for value in [json!(0.98), Value::Null] {
        let stored = exchange(false, Some(value), vec![sse(&events(), true)]).await;
        let sample = stored.attempts[0].top_p.unwrap();
        assert_eq!(sample.client_set, Some(true));
        assert_eq!(sample.upstream_set, Some(false));
        assert_eq!(sample.status, TopPStatus::Observed);
        assert_eq!(sample.source, TopPSource::Completed);
    }
}

#[test]
fn top_p_http_failover_keeps_the_success_on_the_backup_only() {
    let rejection = (axum::http::StatusCode::TOO_MANY_REQUESTS, axum::Json(json!({
        "error":{"type":"rate_limit_error","code":"turn_rate_limit_exceeded","message":"At capacity"}
    }))).into_response();
    let mut frames = events();
    frames[0]["response"]["top_p"] = json!(1.0);
    frames[2]["response"]["top_p"] = json!(1.0);
    // Debug builds can exhaust the default Windows test stack while dispatching
    // the second HTTP route. Match the desktop stack for this fixture only.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_stack_size(8 * 1024 * 1024)
        .enable_all()
        .build()
        .unwrap();
    let detail = runtime.block_on(exchange(false, None, vec![rejection, sse(&frames, true)]));
    let [failed, success] = detail.attempts.as_slice() else {
        panic!("expected two attempts")
    };
    assert_eq!(failed.account_id, "pool-a");
    assert_eq!(failed.status, Some(429));
    assert!(!failed.success);
    assert_eq!(success.account_id, "pool-b");
    assert!(success.success);
    assert!(failed.top_p.is_none());
    assert_eq!(success.top_p.unwrap().status, TopPStatus::WithinReference);
}

#[tokio::test]
async fn top_p_sqlite_late_snapshot_keeps_only_the_same_attempt() {
    let detail = exchange(false, None, vec![sse(&events(), true)]).await;
    let db = Connection::open_in_memory().unwrap();
    insert_request_diagnostic(&db, detail.clone()).unwrap();
    let mut legacy = serde_json::to_value(&detail).unwrap();
    legacy["attempts"][0]
        .as_object_mut()
        .unwrap()
        .remove("topP");
    let mut update: CodexLocalAccessRequestDetail = serde_json::from_value(legacy).unwrap();
    assert!(update.attempts[0].top_p.is_none());
    update.captured_at_ms += 1;
    insert_request_diagnostic(&db, update.clone()).unwrap();
    let read = || {
        read_request_diagnostic(&db, &detail.request_id)
            .unwrap()
            .unwrap()
    };
    assert_eq!(read().attempts[0].top_p.unwrap().status, TopPStatus::Drift);
    // Late arrival of the full snapshot also fills a missing observation.
    let partial = update.attempts[0].clone();
    let mut later = update.clone();
    later.request_id = "partial-first".into();
    let mut earlier = detail.clone();
    earlier.request_id = later.request_id.clone();
    insert_request_diagnostic(&db, later.clone()).unwrap();
    insert_request_diagnostic(&db, earlier).unwrap();
    let filled = read_request_diagnostic(&db, &later.request_id)
        .unwrap()
        .unwrap();
    assert_eq!(filled.attempts[0].top_p, detail.attempts[0].top_p);
    for different in [
        CodexLocalAccessRequestAttempt {
            account_id: "pool-b".into(),
            ..partial.clone()
        },
        CodexLocalAccessRequestAttempt {
            model_id: "other".into(),
            ..partial.clone()
        },
        CodexLocalAccessRequestAttempt {
            started_at_ms: partial.started_at_ms + 1,
            ..partial.clone()
        },
        CodexLocalAccessRequestAttempt {
            success: false,
            ..partial.clone()
        },
    ] {
        update.captured_at_ms += 1;
        update.attempts[0] = different;
        insert_request_diagnostic(&db, update.clone()).unwrap();
        insert_request_diagnostic(&db, detail.clone()).unwrap();
        assert!(read().attempts[0].top_p.is_none());
        let mut full = detail.clone();
        full.captured_at_ms = update.captured_at_ms;
        insert_request_diagnostic(&db, full).unwrap();
    }
}

#[tokio::test]
async fn top_p_http_aggregated_sse_keeps_conflicts_and_respects_invalid_terminals() {
    let mut frames = events();
    frames[2]["response"]["top_p"] = json!(1.0);
    let stored = exchange(false, None, vec![sse(&frames, true)]).await;
    let sample = stored.attempts[0].top_p.unwrap();
    assert_eq!(sample.status, TopPStatus::Conflict);
    assert_eq!(sample.observed, 1.0);
    assert_eq!(sample.source, TopPSource::Completed);
    frames[2]["response"]["top_p"] = Value::Null;
    let stored = exchange(false, None, vec![sse(&frames, false)]).await;
    assert!(stored.attempts[0].top_p.is_none());
}
