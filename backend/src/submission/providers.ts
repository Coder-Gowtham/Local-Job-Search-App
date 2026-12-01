/**
 * Submission providers. The first version ships only the manual provider: the user opens the official
 * application form and submits it themselves. A future provider (e.g. one that uses a candidate-side
 * submission API where the platform officially supports it) implements the same interface.
 *
 * Invariants enforced by the routes, regardless of provider:
 *   1. Every submission requires an explicit per-job approval (`reviewed: true`) from the user.
 *   2. A job is marked Applied only after the user records confirmation that the submission happened.
 */
export interface SubmissionJob {
  id: number;
  provider: string;
  applyUrl: string;
  company: string;
  title: string;
}

export interface SubmissionResult {
  mode: 'manual' | 'automated';
  /** For manual mode: the official form to open. */
  openUrl?: string;
  /** For automated providers: provider reference for the submitted application. */
  reference?: string;
  message: string;
}

export interface SubmissionProvider {
  id: string;
  supports(job: SubmissionJob): boolean;
  submit(job: SubmissionJob, payload: { resumeVariant: string | null }): Promise<SubmissionResult>;
}

export const manualProvider: SubmissionProvider = {
  id: 'manual',
  supports: () => true,
  async submit(job) {
    return {
      mode: 'manual',
      openUrl: job.applyUrl,
      message: 'Open the official form, review and submit it yourself, then confirm here.',
    };
  },
};

/** Ordered: the first provider that supports a job wins. Manual is always last. */
const registry: SubmissionProvider[] = [manualProvider];

export function providerFor(job: SubmissionJob): SubmissionProvider {
  return registry.find((p) => p.supports(job)) ?? manualProvider;
}
