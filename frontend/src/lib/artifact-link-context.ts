import { getContext, setContext } from "svelte";
import type { ArtifactLink } from "./project-location";

export type ArtifactLinkHandler = (link: ArtifactLink) => void;

export const ARTIFACT_LINK_HANDLER = Symbol("artifact-link-handler");

export function setArtifactLinkHandler(handler: ArtifactLinkHandler): void {
  setContext(ARTIFACT_LINK_HANDLER, handler);
}

export function getArtifactLinkHandler(): ArtifactLinkHandler | undefined {
  return getContext<ArtifactLinkHandler | undefined>(ARTIFACT_LINK_HANDLER);
}
