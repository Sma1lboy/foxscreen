// Moved to @foxscreen/cutti-core (src/timeline/transitionModel.ts) so the headless CLI and
// the editor share one timeline source of truth. This shim keeps existing
// desktop import paths working; new code may import the subpath directly.
export * from "@foxscreen/cutti-core/timeline";
