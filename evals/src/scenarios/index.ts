import { ScenarioRegistry } from "../scenario.ts";
import { askModeApprovalsScenario } from "./ask-mode-approvals.ts";
import { autoModeCheckpointScenario } from "./auto-mode-checkpoint.ts";
import { cancellationScenario } from "./cancellation.ts";
import { compactionAndResumeScenario } from "./compaction-and-resume.ts";
import { configPrecedenceScenario } from "./config-precedence.ts";
import { delegationApplyScenario } from "./delegation-apply.ts";
import { delegationConcurrencyScenario } from "./delegation-concurrency.ts";
import { delegationGraphScenario } from "./delegation-graph.ts";
import { delegationIsolationScenario } from "./delegation-isolation.ts";
import { delegationLimitsScenario } from "./delegation-limits.ts";
import { delegationObservabilityScenario } from "./delegation-observability.ts";
import { delegationResumeScenario } from "./delegation-resume.ts";
import { editAndShellVerificationScenario } from "./edit-and-shell-verification.ts";
import { gatewayBudgetTraceScenario } from "./gateway-budget-trace.ts";
import { gatewayRoutingFallbackScenario } from "./gateway-routing-fallback.ts";
import { liveEditScenario } from "./live-edit.ts";
import { liveExplainScenario } from "./live-explain.ts";
import { liveGraphScenario } from "./live-graph.ts";
import { liveResumeScenario } from "./live-resume.ts";
import { liveReviewScenario } from "./live-review.ts";
import { liveTestScenario } from "./live-test.ts";
import { planModeReadOnlyScenario } from "./plan-mode-read-only.ts";
import { resumeMismatchScenario } from "./resume-mismatch.ts";
import { retryAndMaxStepsScenario } from "./retry-and-max-steps.ts";
import { sessionToleranceScenario } from "./session-tolerance.ts";
import { smokeScenario } from "./smoke.ts";
import { toolErrorRecoveryScenario } from "./tool-error-recovery.ts";

export function createRegistry(): ScenarioRegistry {
  return new ScenarioRegistry()
    .register(smokeScenario)
    .register(planModeReadOnlyScenario)
    .register(askModeApprovalsScenario)
    .register(autoModeCheckpointScenario)
    .register(toolErrorRecoveryScenario)
    .register(retryAndMaxStepsScenario)
    .register(cancellationScenario)
    .register(editAndShellVerificationScenario)
    .register(compactionAndResumeScenario)
    .register(resumeMismatchScenario)
    .register(delegationLimitsScenario)
    .register(delegationGraphScenario)
    .register(delegationConcurrencyScenario)
    .register(delegationIsolationScenario)
    .register(delegationApplyScenario)
    .register(delegationObservabilityScenario)
    .register(delegationResumeScenario)
    .register(sessionToleranceScenario)
    .register(configPrecedenceScenario)
    .register(gatewayRoutingFallbackScenario)
    .register(gatewayBudgetTraceScenario)
    .register(liveExplainScenario)
    .register(liveEditScenario)
    .register(liveTestScenario)
    .register(liveReviewScenario)
    .register(liveResumeScenario)
    .register(liveGraphScenario);
}
