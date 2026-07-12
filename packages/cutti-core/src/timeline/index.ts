/**
 * The clip-based multi-track timeline model — pure, render-agnostic, node +
 * browser safe. Moved here from the desktop package so the headless CLI (the
 * editing agent's API surface) and the editor drive the SAME clip/track/
 * transition logic. Exported as the `@foxscreen/cutti-core/timeline` subpath
 * (not the root index — `TrackKind`/`makeTrack` would collide with the
 * segment-engine model).
 */
export * from "./beats";
export * from "./clipModel";
export * from "./diff";
export * from "./fcpxml";
export * from "./fromFlat";
export * from "./keyframeModel";
export * from "./layouts";
export * from "./linkModel";
export * from "./markerModel";
export * from "./ops";
export * from "./opsDelta";
export * from "./sequenceModel";
export * from "./sourceMap";
export * from "./textAnimation";
export * from "./textModel";
export * from "./textPresets";
export * from "./trackModel";
export * from "./transcriptEdit";
export * from "./transitionModel";
export * from "./validateProjectFile";
