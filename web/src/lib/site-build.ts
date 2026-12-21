/**
 * Build-time guards for release artifacts. Kept pure so the rules can be
 * tested without writing deployment files.
 */

export function parseEvidenceForBuild(
  raw: string | null,
  release: boolean,
): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    if (release) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `deployments/evidence.json is not valid JSON: ${message}. Fix or remove it before a release build.`,
      );
    }
    return null;
  }
}

export function localDeploymentForBuild(
  hasLocal: boolean,
  release: boolean,
): boolean {
  if (hasLocal && release) {
    throw new Error(
      "deployments/local.json is present during a release build. Remove the local deployment file before releasing so local addresses are not published.",
    );
  }
  return hasLocal;
}
