/**
 * Re-export shim: the pure transcription algorithm moved to
 * `@foxscreen/cutti-core` (src/transcribe.ts) so the node CLI
 * (`cutti transcribe`) and this worker share one implementation.
 * Desktop `TrimRegion` is a structural superset of core `TrimRangeMs`.
 */
export {
	runTranscription,
	type TranscriberFn,
	type TrimRangeMs,
} from "@foxscreen/cutti-core";
