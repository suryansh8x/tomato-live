import { dismissToast, useApp } from "../store";
import { cx, humanStatus, initials, statusTone, surgeTone } from "../utils";
import { Icon, type IconName } from "./Icon";

export function statusLabel(status: string): string {
  switch (status) {
    case "PLACED":
      return "Placed";
    case "ACCEPTED":
      return "Accepted";
    case "READY":
      return "Ready";
    case "PICKED_UP":
      return "Picked up";
    case "DELIVERED":
      return "Delivered";
    case "CANCELLED":
      return "Cancelled";
    default:
      return status || "Unknown";
  }
}

export function StatusBadge({ status, size = "md", label }: { status: string; size?: "sm" | "md"; label?: string }) {
  return (
    <span class={cx("badge", `badge-${statusTone(status)}`, size === "sm" && "badge-sm")}>
      <i class="badge-dot" />
      {label ?? statusLabel(status)}
    </span>
  );
}

export function PaymentBadge({ order, size = "sm" }: { order: { payment_status?: string; paid?: boolean }; size?: "sm" | "md" }) {
  const ok = order.paid || order.payment_status === "SUCCEEDED";
  return (
    <span class={cx("badge", ok ? "badge-green" : "badge-amber", size === "sm" && "badge-sm")}>
      <Icon name={ok ? "check" : "clock"} size={12} strokeWidth={2.2} />
      {ok ? "Paid" : "Payment pending"}
    </span>
  );
}

export function surgeToneFor(level: string | undefined, multiplier = 1): string {
  const mapped = surgeTone(level);
  if (mapped !== "gray") return mapped;
  return multiplier > 1.01 ? "orange" : "gray";
}

export function SurgeBadge({
  multiplier,
  level,
  size = "md",
  quiet,
}: {
  multiplier?: number;
  level?: string;
  size?: "sm" | "md";
  quiet?: boolean;
}) {
  const value = multiplier ?? 1;
  const lvl = (level || "NORMAL").toUpperCase();
  if (quiet && value <= 1.01) return null;
  const tone = surgeToneFor(lvl, value);
  return (
    <span class={cx("surge-pill", `surge-${tone}`, size === "sm" && "surge-sm")} title={`Surge ${value.toFixed(2)}× (${lvl})`}>
      <Icon name="flame" size={size === "sm" ? 11 : 13} strokeWidth={2} />
      <span class="surge-mult">{value % 1 === 0 ? value.toFixed(1) : value.toFixed(2).replace(/0$/, "")}×</span>
      <span class="surge-level">{lvl}</span>
    </span>
  );
}

export function Avatar({
  name,
  size = 36,
  tone = "ink",
  className,
}: {
  name?: string | null;
  size?: number;
  tone?: "ink" | "tomato" | "basil" | "amber" | "blue" | "paper";
  className?: string;
}) {
  return (
    <span
      class={cx("avatar", `avatar-${tone}`, className)}
      style={{ width: `${size}px`, height: `${size}px`, fontSize: `${Math.max(11, Math.round(size * 0.36))}px` }}
      aria-hidden="true"
    >
      {initials(name, "?")}
    </span>
  );
}

export function CountdownRing({
  totalSeconds,
  remainingSeconds,
  size = 58,
  stroke = 4.5,
}: {
  totalSeconds: number;
  remainingSeconds: number;
  size?: number;
  stroke?: number;
}) {
  const safeTotal = Math.max(1, totalSeconds);
  const remaining = Math.max(0, remainingSeconds);
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const ratio = Math.min(1, remaining / safeTotal);
  const tone = remaining <= 5 ? "danger" : remaining <= 12 ? "warn" : "safe";
  return (
    <span class={cx("ring", `ring-${tone}`)} style={{ width: `${size}px`, height: `${size}px` }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle class="ring-track" cx={size / 2} cy={size / 2} r={radius} fill="none" stroke-width={stroke} />
        <circle
          class="ring-value"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke-width={stroke}
          stroke-linecap="round"
          stroke-dasharray={circumference}
          stroke-dashoffset={circumference * (1 - ratio)}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      <span class="ring-label">
        <strong>{Math.ceil(remaining)}</strong>
        <small>sec</small>
      </span>
    </span>
  );
}

export function Spinner({ size = 16, className }: { size?: number; className?: string }) {
  return <Icon name="loader" size={size} className={cx("spin", className)} />;
}

export function LiveDot({ tone = "basil", pulse = true }: { tone?: "basil" | "amber" | "tomato" | "gray"; pulse?: boolean }) {
  return <span class={cx("live-dot", `live-dot-${tone}`, pulse && "is-pulsing")} aria-hidden="true" />;
}

const TOAST_ICON: Record<string, IconName> = {
  info: "info",
  success: "check-circle",
  warn: "alert",
  error: "alert-circle",
};

export function Toasts() {
  const { toasts } = useApp();
  if (toasts.length === 0) return null;
  return (
    <div class="toasts" role="region" aria-label="Notifications">
      {toasts.map((t) => (
        <div key={t.id} class={cx("toast", `toast-${t.tone}`)} role="status">
          <span class="toast-icon">
            <Icon name={TOAST_ICON[t.tone] ?? "info"} size={18} />
          </span>
          <div class="toast-body">
            {t.title && <strong class="toast-title">{t.title}</strong>}
            <span class="toast-text">{t.text}</span>
            {t.action && (
              <button
                type="button"
                class="toast-action"
                onClick={() => {
                  t.action?.run();
                  dismissToast(t.id);
                }}
              >
                {t.action.label}
                <Icon name="arrow-right" size={13} />
              </button>
            )}
          </div>
          <button type="button" class="toast-close" aria-label="Dismiss" onClick={() => dismissToast(t.id)}>
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Horizontal lifecycle stepper: Placed → Accepted → Ready → Picked up → Delivered. */
export function Lifecycle({ order, compact = false }: { order: { status: string }; compact?: boolean }) {
  const steps = [
    { label: "Placed", icon: "receipt" as IconName },
    { label: "Accepted", icon: "store" as IconName },
    { label: "Ready", icon: "package" as IconName },
    { label: "Picked up", icon: "bike" as IconName },
    { label: "Delivered", icon: "home" as IconName },
  ];
  const indexByStatus: Record<string, number> = { PLACED: 0, ACCEPTED: 1, READY: 2, PICKED_UP: 3, DELIVERED: 4 };
  const cancelled = order.status === "CANCELLED";
  const current = cancelled ? 0 : indexByStatus[order.status] ?? 0;
  return (
    <ol class={cx("lifecycle", compact && "lifecycle-compact", cancelled && "is-cancelled")} aria-label="Order progress">
      {steps.map((step, index) => {
        const state = cancelled ? (index === 0 ? "cancelled" : "upcoming") : index < current ? "done" : index === current ? "current" : "upcoming";
        return (
          <li key={step.label} class={cx("life-step", `is-${state}`)}>
            <span class="life-node">
              {index < steps.length - 1 && <i class="life-line" />}
              <span class="life-dot">
                <Icon name={state === "done" ? "check" : step.icon} size={compact ? 12 : 14} strokeWidth={2.1} />
              </span>
            </span>
            <span class="life-label">{cancelled && index === 0 ? "Cancelled" : step.label}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** Small inline sparkline bars from a history of values. */
export function MiniBars({ values, tone = "tomato" }: { values: number[]; tone?: string }) {
  const data = values.length >= 2 ? values.slice(-16) : [0, 0, 0, 0, 0, 0];
  const max = Math.max(1, ...data);
  return (
    <span class={cx("mini-bars", `mini-bars-${tone}`)} aria-hidden="true">
      {data.map((value, index) => (
        <i key={index} style={{ height: `${Math.max(12, Math.round((value / max) * 100))}%` }} />
      ))}
    </span>
  );
}

export function humanOrderStatus(order: { status: string; payment_status?: string }): string {
  return humanStatus(order as never);
}
