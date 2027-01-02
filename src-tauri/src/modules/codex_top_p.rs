//! Passive Responses metadata. Callers own the success and route decisions.
use serde::{Deserialize, Serialize};
use serde_json::Value;

const DRIFT: f64 = 0.005;
const EVENT_TOLERANCE: f64 = 1e-6;
const DRIFT_TOLERANCE: f64 = 1e-12;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TopPSource {
    Json,
    Created,
    Completed,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TopPStatus {
    Observed,
    WithinReference,
    Drift,
    Conflict,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopPObservation {
    pub observed: f64,
    pub source: TopPSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_set: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inherited: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_set: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference: Option<f64>,
    pub status: TopPStatus,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundTopP {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<TopPObservation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<Vec<Option<TopPObservation>>>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct TopPContext {
    pub client_set: Option<bool>,
    pub inherited: Option<bool>,
    pub upstream_set: Option<bool>,
    pub official: bool,
    pub model: String,
}

impl TopPContext {
    /// A locally constructed, single-turn test with no intermediary rewrite.
    pub fn direct(body: &Value, official: bool) -> Self {
        let set = body.as_object().map(|map| map.contains_key("top_p"));
        Self {
            client_set: set,
            inherited: Some(false),
            upstream_set: set,
            official,
            model: body
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        }
    }

    fn reference(&self) -> Option<f64> {
        // Product heuristics, never request defaults or a claim about model quality.
        match self.model.as_str() {
            "gpt-6.3-astra" | "gpt-6.2-sol"
                if self.official
                    && self.client_set == Some(false)
                    && self.inherited == Some(false)
                    && self.upstream_set == Some(false) =>
            {
                Some(1.0)
            }
            _ => None,
        }
    }
}

fn read_top_p(response: &Value) -> Option<f64> {
    response
        .get("top_p")?
        .as_f64()
        .filter(|p| (0.0..=1.0).contains(p))
}

/// One collector per actual attempt. No event, request body or ID is serialized.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct TopPCollector {
    created_id: Option<String>,
    created_value: Option<f64>,
    reported_model: Option<String>,
    model_mismatch: bool,
    conflict: bool,
    terminal: bool,
    value: Option<(f64, TopPSource)>,
}

impl TopPCollector {
    pub fn json(&mut self, response: &Value) {
        self.record(response, TopPSource::Json);
    }

    /// `response` is the original nested object, never the event envelope.
    pub fn observe(&mut self, kind: &str, response: &Value) {
        match kind {
            "response.created" => self.record(response, TopPSource::Created),
            "response.completed" | "response.done" => self.record(response, TopPSource::Completed),
            _ => {}
        }
    }

    fn record(&mut self, response: &Value, source: TopPSource) {
        if self.terminal {
            return;
        }
        self.terminal = source != TopPSource::Created;
        if response.get("error").is_some_and(|v| !v.is_null())
            || response
                .get("incomplete_details")
                .is_some_and(|v| !v.is_null())
            || (self.terminal && response.get("status").is_some_and(|v| v != "completed"))
        {
            return;
        }
        if let Some(model) = response.get("model").and_then(Value::as_str) {
            let reported = self.reported_model.get_or_insert_with(|| model.to_owned());
            self.model_mismatch |= reported != model;
        }
        let value = read_top_p(response);
        if source == TopPSource::Json {
            self.value = value.map(|p| (p, source));
            return;
        }
        let id = response
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty());
        if let (Some(previous), Some(current)) = (self.created_id.as_deref(), id) {
            self.conflict |= previous != current;
        }
        if let (Some(early), Some(late)) = (self.created_value, value) {
            // Allow only representation error here. The product's larger
            // comparison tolerance applies exclusively to the drift boundary.
            self.conflict |= (early - late).abs() > EVENT_TOLERANCE + f64::EPSILON;
        }
        if source == TopPSource::Created {
            self.created_id = id.map(str::to_owned);
            self.created_value = value;
        } else if let Some(p) = value {
            self.value = Some((p, source));
        } else if response.get("top_p").is_none()
            && !self.conflict
            && id.is_some()
            && id == self.created_id.as_deref()
        {
            self.value = self.created_value.map(|p| (p, TopPSource::Created));
        }
    }

    /// Only called after the channel's existing success checks have passed.
    pub fn finish(
        &self,
        context: &TopPContext,
        response_model: Option<&str>,
    ) -> Option<TopPObservation> {
        let (observed, source) = self.value?;
        let matches_model = !self.model_mismatch
            && [self.reported_model.as_deref(), response_model]
                .into_iter()
                .flatten()
                .all(|model| model == context.model);
        let reference = context
            .reference()
            .filter(|_| !self.conflict && matches_model);
        let status = match reference {
            _ if self.conflict => TopPStatus::Conflict,
            Some(p) if (p - observed).abs() + DRIFT_TOLERANCE >= DRIFT => TopPStatus::Drift,
            Some(_) => TopPStatus::WithinReference,
            None => TopPStatus::Observed,
        };
        Some(TopPObservation {
            observed,
            source,
            client_set: context.client_set,
            inherited: context.inherited,
            upstream_set: context.upstream_set,
            reference,
            status,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ASTRA: &str = "gpt-6.3-astra";

    fn context() -> TopPContext {
        TopPContext::direct(&json!({"model": ASTRA}), true)
    }

    fn direct(response: Value, context: &TopPContext) -> Option<TopPObservation> {
        let mut collector = TopPCollector::default();
        collector.json(&response);
        collector.finish(context, None)
    }

    #[test]
    fn top_p_only_reads_finite_root_numbers() {
        for invalid in [
            json!(null),
            json!(false),
            json!("0.98"),
            json!(-0.01),
            json!(1.01),
        ] {
            assert!(direct(json!({"top_p":invalid}), &context()).is_none());
        }
        assert!(direct(
            json!({"response":{"top_p":0.5}, "output":[{"top_p":0.5}],
            "top_probability":0.98, "text":"top_p: 0.98"}),
            &context()
        )
        .is_none());
        assert_eq!(
            direct(json!({"top_p":0}), &context()).unwrap().observed,
            0.0
        );
    }

    #[test]
    fn top_p_reference_uses_unrounded_values_and_exact_models() {
        for model in [ASTRA, "gpt-6.2-sol"] {
            let request = TopPContext::direct(&json!({"model":model}), true);
            for (value, expected) in [
                (1.0, TopPStatus::WithinReference),
                (0.996, TopPStatus::WithinReference),
                (0.99500001, TopPStatus::WithinReference),
                (0.995, TopPStatus::Drift),
                (0.98, TopPStatus::Drift),
            ] {
                let result = direct(json!({"model": model,"top_p":value}), &request).unwrap();
                assert_eq!(result.status, expected);
                assert_eq!(result.reference, Some(1.0));
            }
        }
        for model in ["gpt-5.6-luna", "gpt-6.3-astra-latest", "GPT-6.3-ASTRA", ""] {
            let result = direct(
                json!({"top_p":0.98}),
                &TopPContext::direct(&json!({"model":model}), true),
            )
            .unwrap();
            assert_eq!(result.status, TopPStatus::Observed);
            assert_eq!(result.reference, None);
        }
    }

    #[test]
    fn top_p_comparison_requires_all_three_negative_flags_and_trusted_route() {
        for request in [
            TopPContext {
                official: false,
                ..context()
            },
            TopPContext {
                client_set: Some(true),
                ..context()
            },
            TopPContext {
                inherited: Some(true),
                ..context()
            },
            TopPContext {
                upstream_set: Some(true),
                ..context()
            },
            TopPContext {
                client_set: None,
                ..context()
            },
            TopPContext {
                inherited: None,
                ..context()
            },
            TopPContext {
                upstream_set: None,
                ..context()
            },
            TopPContext::direct(&json!({"model":ASTRA,"top_p":null}), true),
        ] {
            let result = direct(json!({"top_p":0.98}), &request).unwrap();
            assert_eq!(result.status, TopPStatus::Observed);
            assert_eq!(result.reference, None);
        }
        let result = direct(json!({"top_p":0.98, "model":"gpt-6.2-sol"}), &context()).unwrap();
        assert_eq!(result.status, TopPStatus::Observed);
    }

    fn created() -> TopPCollector {
        let mut collector = TopPCollector::default();
        collector.observe("response.created", &json!({"id":"r", "top_p":0.98}));
        collector
    }

    #[test]
    fn top_p_created_requires_matching_id_and_absent_terminal_key() {
        let mut collector = created();
        assert!(collector.finish(&context(), None).is_none());
        collector.observe("response.output_text.delta", &json!({"id":"r","top_p":0.5}));
        collector.observe("response.completed", &json!({"id":"r"}));
        let result = collector.finish(&context(), None).unwrap();
        assert_eq!(result.source, TopPSource::Created);
        assert_eq!(result.status, TopPStatus::Drift);
        for terminal in [
            json!({}),
            json!({"id":"s"}),
            json!({"id":"r", "top_p":null}),
            json!({"id":"r", "top_p":"0.98"}),
            json!({"id":"r", "top_p":2}),
            json!({"id":"r", "status":"incomplete"}),
            json!({"id":"r","error":{"message":"failed"}}),
        ] {
            let mut collector = created();
            collector.observe("response.completed", &terminal);
            assert!(collector.finish(&context(), None).is_none());
        }
    }

    #[test]
    fn top_p_terminal_wins_and_conflicts_never_alert() {
        for (id, value, status) in [
            ("s", 0.98, TopPStatus::Conflict),
            ("r", 1.0, TopPStatus::Conflict),
            ("r", 0.979999, TopPStatus::Drift),
            ("r", 0.9799989999995, TopPStatus::Conflict),
            ("r", 0.979998, TopPStatus::Conflict),
        ] {
            let mut collector = created();
            collector.observe("response.completed", &json!({"id":id,"top_p":value}));
            collector.observe("response.completed", &json!({"id":id,"top_p":0.1}));
            let result = collector.finish(&context(), None).unwrap();
            assert_eq!(
                (result.observed, result.status, result.source),
                (value, status, TopPSource::Completed)
            );
        }
    }

    #[test]
    fn top_p_only_persists_observation_and_provenance() {
        let mut collector = created();
        collector.observe(
            "response.completed",
            &json!({"id":"r","model":ASTRA,"top_p":0.98}),
        );
        let result = collector.finish(&context(), None).unwrap();
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            json!({"observed":0.98,"source":"completed",
            "clientSet":false,"inherited":false,"upstreamSet":false,"reference":1.0,"status":"drift"})
        );
        assert_eq!(
            collector.finish(&context(), Some("other")).unwrap().status,
            TopPStatus::Observed
        );
    }
}
