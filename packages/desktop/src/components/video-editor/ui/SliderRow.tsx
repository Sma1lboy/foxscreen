/**
 * Slider row — THE one slider layout for panel controls (v3 精修统一, see
 * docs/design/editor-v3-mockup.html .sliderrow): label (left, muted) + native
 * range (flex-1, styled globally in index.css) + mono readout (right, terracotta).
 */

import { cn } from "@/lib/utils";

export function SliderRow({
	label,
	value,
	display,
	min,
	max,
	step,
	disabled = false,
	onChange,
	onCommit,
}: {
	label: string;
	value: number;
	/** Formatted readout, e.g. "45%" / "12px" / "Off". */
	display: string;
	min: number;
	max: number;
	step: number;
	disabled?: boolean;
	onChange: (value: number) => void;
	/** Seal a drag gesture into one undo step (fires on pointer-up/blur). */
	onCommit?: () => void;
}) {
	return (
		<div className={cn("flex items-center gap-2.5", disabled && "opacity-40")}>
			<span className="w-16 shrink-0 text-[11.5px] text-muted-foreground">{label}</span>
			<input
				type="range"
				aria-label={label}
				min={min}
				max={max}
				step={step}
				value={value}
				disabled={disabled}
				onChange={(e) => onChange(Number(e.target.value))}
				onPointerUp={() => onCommit?.()}
				onBlur={() => onCommit?.()}
				className="min-w-0 flex-1 disabled:cursor-not-allowed"
			/>
			<span className="w-11 shrink-0 text-right font-mono text-[11px] text-primary">{display}</span>
		</div>
	);
}
