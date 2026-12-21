import { Button, cn } from "@pi-spore/ui";
import { type PointerEvent, useState } from "react";

export function effortName(level: string) {
  return level === "xhigh" ? "XHigh" : level.charAt(0).toUpperCase() + level.slice(1);
}

function shortName(level: string) {
  if (level === "minimal") return "Min";
  if (level === "medium") return "Med";
  return effortName(level);
}

export function Effort({
  levels,
  value,
  pending,
  disabled,
  onPick,
}: {
  levels: string[];
  value: string | undefined;
  pending: string | undefined;
  disabled: boolean;
  onPick: (level: string) => void;
}) {
  const [drag, setDrag] = useState<number>();
  const index = levels.indexOf(value ?? "");
  const preview = drag ?? (pending ? levels.indexOf(pending) : index);
  const position = `${((preview + 0.5) * 100) / levels.length}%`;
  const stop = (event: PointerEvent<HTMLInputElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    const at = Math.floor(((event.clientX - left) / width) * levels.length);
    return Math.max(0, Math.min(at, levels.length - 1));
  };
  const pick = (at: number) => {
    const level = levels[at];
    if (!disabled && level && level !== value) onPick(level);
  };

  return (
    <section className="mt-5" aria-label="Effort">
      <div className="mb-2 flex justify-between gap-2 px-1">
        Effort
        <strong className="text-accent-strong">{value ? effortName(value) : "Unknown"}</strong>
      </div>
      {levels.length === 0 ? (
        <p className="text-muted">Pi reported no available effort levels.</p>
      ) : index < 0 ? (
        <>
          <p className="text-muted">
            {value
              ? "This model does not support the current effort."
              : "Pi did not report the current effort."}
          </p>
          <div className="mt-2 flex flex-wrap gap-1">
            {levels.map((level) => (
              <Button key={level} disabled={disabled} onClick={() => onPick(level)}>
                {effortName(level)}
              </Button>
            ))}
          </div>
        </>
      ) : levels.length === 1 ? (
        <p className="text-muted">This model supports only {effortName(value ?? "")}.</p>
      ) : (
        <div className="relative">
          <div
            aria-hidden="true"
            className="relative flex h-11 items-center overflow-hidden rounded-full bg-bg shadow-inner"
          >
            <div
              className="effort-fill absolute inset-y-0 left-0 rounded-l-full motion-safe:transition-[width]"
              style={{ width: position }}
            />
            {levels.map((level) => (
              <span key={level} className="relative flex flex-1 justify-center">
                <span className="size-1.25 rounded-full bg-muted" />
              </span>
            ))}
            <div
              className="absolute size-8.5 -translate-x-1/2 rounded-full bg-linear-to-br from-on-accent to-accent-strong shadow-lg motion-safe:transition-[left]"
              style={{ left: position }}
            />
          </div>
          <div className="mt-2 flex text-center text-xs text-muted" aria-hidden="true">
            {levels.map((level, i) => (
              <span
                key={level}
                className={cn("min-w-0 flex-1", preview === i && "font-bold text-accent-strong")}
              >
                {shortName(level)}
              </span>
            ))}
          </div>
          <input
            type="range"
            min={0}
            max={levels.length - 1}
            value={preview}
            aria-label="Effort"
            aria-valuetext={effortName(levels[preview] ?? "")}
            aria-disabled={disabled}
            className="absolute inset-0 h-full w-full touch-none cursor-pointer opacity-0"
            onChange={(event) => {
              // Touch browsers can fire native input events during a pointer drag.
              if (drag === undefined) pick(event.currentTarget.valueAsNumber);
            }}
            onPointerDown={(event) => {
              event.preventDefault();
              if (disabled || event.button !== 0 || !event.isPrimary) return;
              event.currentTarget.focus();
              event.currentTarget.setPointerCapture(event.pointerId);
              setDrag(stop(event));
            }}
            onPointerMove={(event) => {
              if (drag !== undefined && event.isPrimary) setDrag(stop(event));
            }}
            onLostPointerCapture={() => setDrag(undefined)}
            onPointerUp={(event) => {
              if (drag === undefined || !event.isPrimary) return;
              setDrag(undefined);
              pick(stop(event));
            }}
          />
        </div>
      )}
    </section>
  );
}
