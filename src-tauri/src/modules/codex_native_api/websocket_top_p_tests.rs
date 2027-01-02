use super::*;
use crate::modules::codex_top_p::{TopPSource, TopPStatus};

const MODEL: &str = "gpt-6.3-astra";

fn turn(id: &str, top_p: f64) -> Vec<Value> {
    vec![
        json!({"type":"response.created","sequence_number":0,"response":{
            "id":id,"object":"response","status":"in_progress","model":MODEL,"top_p":top_p
        }}),
        json!({"type":"response.output_text.delta","sequence_number":1,"item_id":"msg_demo",
            "output_index":0,"content_index":0,"delta":"OK"}),
        json!({"type":"response.completed","sequence_number":2,"response":{
            "id":id,"object":"response","status":"completed","model":MODEL,"top_p":top_p,
            "output":[{"id":"msg_demo","type":"message","role":"assistant","status":"completed",
                "content":[{"type":"output_text","text":"OK","annotations":[]}]}],
            "usage":{"input_tokens":5,"output_tokens":1,"total_tokens":6}
        }}),
    ]
}

async fn send_turn(socket: &mut ClientSocket, body: Value) {
    socket
        .send(ClientMessage::Text(body.to_string().into()))
        .await
        .unwrap();
    let events = terminal(socket).await;
    assert_eq!(
        events
            .iter()
            .map(|event| event["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "response.created",
            "response.output_text.delta",
            "response.completed"
        ]
    );
    assert_eq!(events[1]["delta"], "OK");
    assert_eq!(events[2]["response"]["status"], "completed");
    assert_eq!(events[2]["response"]["usage"]["total_tokens"], 6);
}

#[tokio::test]
async fn top_p_websocket_separates_inheritance_from_a_complete_new_turn() {
    for reconnect in [false, true] {
        let mut second = turn("resp_second", 0.98);
        second[2]["response"]
            .as_object_mut()
            .unwrap()
            .remove("top_p");
        let fixture = Fixture::start(
            Behavior::ScriptedTurns(vec![
                turn("completed", 1.0),
                second,
                turn("resp_third", 0.98),
            ]),
            policy(),
            false,
        )
        .await;
        let mut socket = connect(&fixture).await;
        let mut first = root();
        first["model"] = json!(MODEL);
        first["top_p"] = json!(0.98);
        send_turn(&mut socket, first).await;
        let mut append = next();
        append["type"] = json!("response.append");
        append.as_object_mut().unwrap().remove("model");
        send_turn(&mut socket, append).await;
        if reconnect {
            let _ = socket.close(None).await;
            socket = connect(&fixture).await;
        }
        let mut third = next();
        third["model"] = json!(MODEL);
        third["previous_response_id"] = json!("resp_second");
        send_turn(&mut socket, third).await;
        let _ = socket.close(None).await;
        let host = fixture.host.clone();
        let first = fixture.first.clone();
        let second = fixture.second.clone();
        fixture.finish().await;
        assert_eq!(
            first.handshakes.lock().unwrap().len(),
            if reconnect { 2 } else { 1 }
        );
        assert!(second.requests.lock().unwrap().is_empty());
        assert!(host.failures.lock().unwrap().is_empty());
        let sent = first.requests.lock().unwrap();
        let reports = host.reports.lock().unwrap();
        assert_eq!(sent.len(), 3);
        assert_eq!(reports.len(), 3);
        for ((_, wire), report) in sent.iter().zip(reports.iter()) {
            assert_eq!(wire["model"], MODEL);
            assert!(wire.get("top_p").is_none());
            assert!(report.success);
            assert_eq!(report.account_id, "a");
            assert_eq!(report.usage.as_ref().unwrap()["total_tokens"], 6);
            let context = report.diagnostics.as_ref().unwrap();
            assert_eq!(context.attempts.len(), 1);
            assert!(context.payloads.is_empty());
        }
        let samples = reports
            .iter()
            .map(|report| {
                report.diagnostics.as_ref().unwrap().attempts[0]
                    .top_p
                    .unwrap()
            })
            .collect::<Vec<_>>();
        assert_eq!(samples[0].observed, 1.0);
        assert_eq!(samples[0].client_set, Some(true));
        assert_eq!(samples[0].upstream_set, Some(false));
        assert_eq!(samples[0].status, TopPStatus::Observed);
        assert_eq!(samples[1].source, TopPSource::Created);
        assert_eq!(samples[1].client_set, Some(false));
        assert_eq!(samples[1].inherited, Some(true));
        assert_eq!(samples[1].upstream_set, Some(false));
        assert_eq!(samples[1].status, TopPStatus::Observed);
        assert_eq!(samples[2].observed, 0.98);
        assert_eq!(samples[2].inherited, Some(false));
        assert_eq!(samples[2].status, TopPStatus::Drift);
    }
}

#[tokio::test]
async fn top_p_websocket_does_not_credit_a_late_terminal_to_the_next_turn() {
    let first = turn("completed", 0.98);
    // The peer repeats A's terminal only after receiving B's request.
    // B has no independent sampling evidence, even if the event is forwarded.
    let late = first[2].clone();
    let fixture = Fixture::start(
        Behavior::ScriptedTurns(vec![first, vec![late]]),
        policy(),
        false,
    )
    .await;
    let mut socket = connect(&fixture).await;
    let mut initial = root();
    initial["model"] = json!(MODEL);
    send_turn(&mut socket, initial).await;
    let mut follow_up = next();
    follow_up["model"] = json!(MODEL);
    socket
        .send(ClientMessage::Text(follow_up.to_string().into()))
        .await
        .unwrap();
    let events = terminal(&mut socket).await;
    assert_eq!(events.last().unwrap()["response"]["id"], "completed");
    let _ = socket.close(None).await;
    let host = fixture.host.clone();
    assert_eq!(fixture.first.handshakes.lock().unwrap().len(), 1);
    assert_eq!(fixture.first.requests.lock().unwrap().len(), 2);
    assert!(fixture.second.requests.lock().unwrap().is_empty());
    fixture.finish().await;
    let reports = host.reports.lock().unwrap();
    assert_eq!(reports.len(), 2);
    let original = &reports[0].diagnostics.as_ref().unwrap().attempts;
    let next = &reports[1].diagnostics.as_ref().unwrap().attempts;
    assert_eq!(original.len(), 1);
    assert_eq!(next.len(), 1);
    assert_eq!(original[0].top_p.unwrap().status, TopPStatus::Drift);
    assert!(next[0].success);
    assert!(next[0].top_p.is_none());
}

#[tokio::test]
async fn top_p_websocket_rejected_creation_cannot_contaminate_the_backup() {
    let mut rejected = turn("resp_rejected", 0.98);
    rejected.truncate(1);
    rejected.push(json!({"type":"error","error":{
        "code":"server_is_overloaded","type":"service_unavailable_error","message":"overloaded"
    }}));
    let fixture = Fixture::start_with_second(
        Behavior::ScriptedTurns(vec![rejected]),
        Behavior::ScriptedTurns(vec![turn("resp_backup", 1.0)]),
        ExecutionPolicy {
            credential_retries: 0,
            status_retries: 0,
            ..policy()
        },
        false,
    )
    .await;
    let mut socket = connect(&fixture).await;
    let mut body = root();
    body["model"] = json!(MODEL);
    send_turn(&mut socket, body).await;
    let _ = socket.close(None).await;
    let host = fixture.host.clone();
    assert_eq!(fixture.first.requests.lock().unwrap().len(), 1);
    assert_eq!(fixture.second.requests.lock().unwrap().len(), 1);
    fixture.finish().await;
    assert_eq!(host.failures.lock().unwrap()[0].1, 503);
    let reports = host.reports.lock().unwrap();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0].account_id, "b");
    assert_eq!(reports[0].usage.as_ref().unwrap()["total_tokens"], 6);
    let attempts = &reports[0].diagnostics.as_ref().unwrap().attempts;
    assert_eq!(attempts.len(), 2);
    assert_eq!(attempts[0].account_id, "a");
    assert!(!attempts[0].success);
    assert_eq!(attempts[1].account_id, "b");
    assert!(attempts[1].success);
    assert!(attempts[0].top_p.is_none());
    let success = attempts[1].top_p.unwrap();
    assert_eq!(success.observed, 1.0);
    assert_eq!(success.status, TopPStatus::WithinReference);
}

#[tokio::test]
async fn top_p_websocket_third_party_preserves_explicit_setting_without_a_reference() {
    for set in [false, true] {
        let fixture = Fixture::start(
            Behavior::ScriptedTurns(vec![turn("resp_vendor", 0.98)]),
            policy(),
            false,
        )
        .await;
        fixture.host.refreshable.store(false, Ordering::Release);
        let mut body = root();
        body["model"] = json!(MODEL);
        if set {
            body["top_p"] = json!(0.98);
        }
        let mut socket = connect(&fixture).await;
        send_turn(&mut socket, body.clone()).await;
        let _ = socket.close(None).await;
        let host = fixture.host.clone();
        let sent = fixture.first.requests.lock().unwrap().clone();
        fixture.finish().await;
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].1.get("top_p"), body.get("top_p"));
        let reports = host.reports.lock().unwrap();
        let sample = reports[0].diagnostics.as_ref().unwrap().attempts[0]
            .top_p
            .unwrap();
        assert_eq!(sample.upstream_set, Some(set));
        assert_eq!(sample.client_set, Some(set));
        assert_eq!(sample.observed, 0.98);
        assert_eq!(sample.status, TopPStatus::Observed);
        assert!(sample.reference.is_none());
    }
}

#[tokio::test]
async fn top_p_websocket_prewarm_and_local_compaction_are_not_business_turns() {
    let fixture = Fixture::start(
        Behavior::ScriptedTurns(vec![turn("warm", 0.98), turn("summary", 0.98)]),
        policy(),
        false,
    )
    .await;
    let mut socket = connect(&fixture).await;
    let mut warm = request();
    warm["model"] = json!(MODEL);
    warm["generate"] = json!(false);
    send_turn(&mut socket, warm).await;
    let mut summary = root();
    summary["model"] = json!(MODEL);
    summary["client_metadata"] = json!({
        "x-codex-turn-metadata":json!({"thread_id":"root","request_kind":"compaction"}).to_string()
    });
    send_turn(&mut socket, summary).await;
    let _ = socket.close(None).await;
    let host = fixture.host.clone();
    assert_eq!(fixture.first.requests.lock().unwrap().len(), 2);
    fixture.finish().await;
    let reports = host.reports.lock().unwrap();
    assert_eq!(reports.len(), 2);
    for report in reports.iter() {
        assert!(report.success);
        assert!(report.diagnostics.as_ref().unwrap().attempts[0]
            .top_p
            .is_none());
    }
}
