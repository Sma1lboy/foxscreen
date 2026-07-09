import { Film, Image } from "lucide-react";
import { useScopedT } from "@/contexts/I18nContext";
import type { ExportFormat } from "@/lib/exporter/types";
import { cn } from "@/lib/utils";
import { SEG_ITEM_ACTIVE, SEG_ITEM_CLASS, SEG_ITEM_IDLE, SEG_TRACK_CLASS } from "./ui/Segmented";

interface FormatSelectorProps {
	selectedFormat: ExportFormat;
	onFormatChange: (format: ExportFormat) => void;
	disabled?: boolean;
}

const formatOptions: Array<{ value: ExportFormat; icon: React.ReactNode }> = [
	{ value: "mp4", icon: <Film className="w-3.5 h-3.5" /> },
	{ value: "gif", icon: <Image className="w-3.5 h-3.5" /> },
];

export function FormatSelector({
	selectedFormat,
	onFormatChange,
	disabled = false,
}: FormatSelectorProps) {
	const t = useScopedT("settings");

	const formatLabels: Record<ExportFormat, string> = {
		mp4: t("exportFormat.mp4"),
		gif: t("exportFormat.gif"),
	};

	return (
		<div className={SEG_TRACK_CLASS} role="tablist">
			{formatOptions.map((option) => {
				const isSelected = selectedFormat === option.value;
				return (
					<button
						key={option.value}
						type="button"
						role="tab"
						aria-selected={isSelected}
						disabled={disabled}
						onClick={() => onFormatChange(option.value)}
						className={cn(
							SEG_ITEM_CLASS,
							"flex items-center justify-center gap-1.5",
							isSelected ? SEG_ITEM_ACTIVE : SEG_ITEM_IDLE,
							disabled && "opacity-50 cursor-not-allowed",
						)}
					>
						{option.icon}
						{formatLabels[option.value]}
					</button>
				);
			})}
		</div>
	);
}
