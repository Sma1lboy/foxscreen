/**
 * Segmented control — THE one segmented style for the whole app (v3 精修统一,
 * see docs/design/editor-v3-mockup.html). Inset track, pill options, active =
 * solid deep terracotta with white text. Also exports the class strings so
 * shadcn <Tabs> (ClipInspector) can render identically without losing its
 * keyboard/a11y behaviour.
 */

/** Track (container) classes — mirrors the mockup's .seg. */
export const SEG_TRACK_CLASS = "flex rounded-[9px] bg-muted/60 p-[3px] gap-[2px]";

/** One option's classes; append the active/inactive variant. */
export const SEG_ITEM_CLASS =
	"flex-1 rounded-[7px] px-2.5 py-[5px] text-[12px] font-medium transition-colors";
export const SEG_ITEM_ACTIVE = "bg-[hsl(16_65%_51%)] text-white font-semibold";
export const SEG_ITEM_IDLE = "text-muted-foreground hover:text-foreground";

export interface SegmentedOption<T extends string> {
	key: T;
	label: string;
}

export function Segmented<T extends string>({
	value,
	options,
	onChange,
	className = "",
	ariaLabel,
}: {
	value: T;
	options: SegmentedOption<T>[];
	onChange: (key: T) => void;
	className?: string;
	ariaLabel?: string;
}) {
	return (
		<div className={`${SEG_TRACK_CLASS} ${className}`} role="tablist" aria-label={ariaLabel}>
			{options.map((opt) => (
				<button
					key={opt.key}
					type="button"
					role="tab"
					aria-selected={value === opt.key}
					onClick={() => onChange(opt.key)}
					className={`${SEG_ITEM_CLASS} ${value === opt.key ? SEG_ITEM_ACTIVE : SEG_ITEM_IDLE}`}
				>
					{opt.label}
				</button>
			))}
		</div>
	);
}
