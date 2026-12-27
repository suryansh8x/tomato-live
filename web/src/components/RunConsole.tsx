import { useEffect, useRef, useState } from "preact/hooks";
import { useNow } from "../hooks";
import { cancelDemoRun, runScenario } from "../demo";
import { openOpsOrder, openTrack, setDemoRun, useApp } from "../store";
import type { DemoRun } from "../types";
import { cx } from "../utils";
import { Icon, type IconName } from "./Icon";
import { Spinner } from "./ui";

function statusMeta(run: DemoRun): { icon: IconName; label: string; tone: string } {
  if (run.status === "running") return { icon: "loader", label: "Running", tone: "tomato" };
  if (run.status === "done") return { icon: "check-circle", label: "Completed", tone: "basil" };
  if (run.status === "cancelled") return { icon: "square", label: "Cancelled", tone: "amber" };
  return { icon: "x-circle", label: "Failed", tone: "red" };
}

function elapsedSeconds(run: DemoRun, now: number): number {
  return Math.max(0, ((run.finishedAt ?? now) - run.startedAt) / 1000);
}

/** Expanded console body (shared by inline and dock variants). */
export function RunConsoleBody({ run }: { run: DemoRun }) {
  const now = useNow(run.status === "running" ? 250 : 1000);
  const logRef = useRef<HTMLDivElement>(null);
  const meta = statusMeta(run);
  const elapsed = elapsedSeconds(run, now);
  const done = run.status !== "running";
  const activeStep = done && run.status === "done" ? run.steps.length - 1 : run.stepIndex;

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [run.logs.length]);

  return (
    <div class="run-body">
      <div class="run-head">
        <span class={cx("run-status-icon", `run-tone-${meta.tone}`)}>
          {run.status === "running" ? <Spinner size={17} /> : <Icon name={meta.icon} size={17} />}
        </span>
        <div class="run-head-text">
          <strong>{run.title}</strong>
          <span>
            {meta.label}
            {run.status === "running" && run.steps[activeStep] ? ` · ${run.steps[activeStep]}` : ""}
            {run.status === "done" ? " · all steps finished" : ""}
          </span>
        </div>
        <span class="run-timer mono">{elapsed.toFixed(1)}s</span>
        {run.status === "running" ? (
          <button type="button" class="btn btn-dark-ghost btn-sm" onClick={() => cancelDemoRun()}>
            <Icon name="square" size={12} />
            Cancel
          </button>
        ) : (
          <div class="run-head-actions">
            <button type="button" class="btn btn-dark-ghost btn-sm" onClick={() => void runScenario(run.kind)} title="Run this scenario again">
              <Icon name="refresh" size={13} />
              Run again
            </button>
            <button type="button" class="btn-icon-dark" aria-label="Clear scenario run" title="Dismiss" onClick={() => setDemoRun(null)}>
              <Icon name="x" size={14} />
            </button>
          </div>
        )}
      </div>

      <ol class="run-steps" aria-label="Scenario steps">
        {run.steps.map((step, index) => {
          const state = index < activeStep || (run.status === "done" && index === run.steps.length - 1) ? "done" : index === activeStep && run.status === "running" ? "current" : index === activeStep && run.status === "done" ? "done" : "upcoming";
          return (
            <li key={step} class={cx("run-step", `is-${state}`)}>
              <i>{state === "done" ? <Icon name="check" size={10} strokeWidth={2.6} /> : index + 1}</i>
              <span>{step}</span>
            </li>
          );
        })}
      </ol>

      <div class="run-log" ref={logRef} role="log" aria-live="polite">
        {run.logs.length === 0 && <p class="run-log-empty">Booting the scenario…</p>}
        {run.logs.map((line, index) => (
          <p key={index} class={cx("run-log-line", `log-${line.tone ?? "info"}`)}>
            <span class="run-log-time mono">+{Math.max(0, (line.t - run.startedAt) / 1000).toFixed(1)}s</span>
            <span class="run-log-text">{line.text}</span>
          </p>
        ))}
      </div>

      {run.result?.orderId && (
        <div class="run-foot">
          <span class="run-foot-label">{done ? "Explore what it produced" : "Watch it live"}</span>
          <div class="run-foot-actions">
            <button type="button" class="btn btn-tomato btn-sm" onClick={() => openTrack(run.result!.orderId!, run.result!.trackToken, "demo-journey", run.city)}>
              <Icon name="navigation" size={13} />
              Open in Track
            </button>
            <button type="button" class="btn btn-dark-ghost btn-sm" onClick={() => openOpsOrder(run.result!.orderId!, run.city)}>
              <Icon name="radar" size={14} />
              Open in console
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Inline dark console used on the Lab page. */
export function RunConsoleInline() {
  const { demoRun } = useApp();
  if (!demoRun) {
    return (
      <div class="run-console is-idle">
        <div class="run-idle">
          <span class="run-idle-icon">
            <Icon name="terminal" size={20} />
          </span>
          <div>
            <strong>No scenario running</strong>
            <p>Pick a scenario above and its live log, step checklist and links will appear here.</p>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div class={cx("run-console", `run-${demoRun.status}`)}>
      <RunConsoleBody run={demoRun} />
    </div>
  );
}

/** Floating dock shown on Ops/Lab while a run exists. */
export function RunDock() {
  const { demoRun } = useApp();
  const [expanded, setExpanded] = useState(false);
  const prevStatus = useRef<string | undefined>(undefined);
  const collapseTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!demoRun) {
      prevStatus.current = undefined;
      return;
    }
    const previous = prevStatus.current;
    prevStatus.current = demoRun.status;
    if (collapseTimer.current !== null) {
      window.clearTimeout(collapseTimer.current);
      collapseTimer.current = null;
    }
    if (demoRun.status === "running") {
      if (previous && previous !== "running") setExpanded(false);
      return;
    }
    if (previous === "running") {
      // Show the finished log with its links, then tuck the dock away so it never blocks the page.
      setExpanded(true);
      collapseTimer.current = window.setTimeout(() => {
        setExpanded(false);
        collapseTimer.current = null;
      }, 6000);
    }
  }, [demoRun?.id, demoRun?.status]);

  useEffect(
    () => () => {
      if (collapseTimer.current !== null) window.clearTimeout(collapseTimer.current);
    },
    [],
  );

  function toggleExpanded(): void {
    if (collapseTimer.current !== null) {
      window.clearTimeout(collapseTimer.current);
      collapseTimer.current = null;
    }
    setExpanded((value) => !value);
  }

  if (!demoRun) return null;
  const meta = statusMeta(demoRun);
  const running = demoRun.status === "running";
  const activeStep = demoRun.status === "done" ? demoRun.steps.length - 1 : demoRun.stepIndex;

  return (
    <div class={cx("run-dock", expanded && "is-expanded", `run-${demoRun.status}`)} role="complementary" aria-label="Scenario console">
      <button
        type="button"
        class="run-dock-head"
        aria-expanded={expanded}
        onClick={toggleExpanded}
      >
        <span class={cx("run-status-icon", `run-tone-${meta.tone}`)}>
          {running ? <Spinner size={16} /> : <Icon name={meta.icon} size={16} />}
        </span>
        <span class="run-dock-title">
          <strong>{demoRun.title}</strong>
          <small>
            {running ? `Step ${activeStep + 1}/${demoRun.steps.length} · ${demoRun.steps[activeStep] ?? ""}` : meta.label}
            {demoRun.city !== "default" ? ` · ${demoRun.city}` : ""}
          </small>
        </span>
        <span class="run-dock-chevron">
          <Icon name={expanded ? "chevron-down" : "chevron-up"} size={15} />
        </span>
      </button>
      {expanded && (
        <div class="run-dock-body">
          <RunConsoleBody run={demoRun} />
        </div>
      )}
    </div>
  );
}
