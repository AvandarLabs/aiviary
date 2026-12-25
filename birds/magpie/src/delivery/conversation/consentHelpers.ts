import type { AskConsent } from "./buildConversation.types.ts";

/** Milliseconds a person has to answer, the same limit as in the child. */
export const CONSENT_TIMEOUT_MS = 60_000;

type GetConsentAnswerOptions = {
  askConsent: AskConsent;
  title: string;
  message: string;
  /** Aborts when the step ends. */
  signal: AbortSignal;
};

/** Asks the question and treats every failure as a refusal. */
async function _askSafely(
  options: Readonly<GetConsentAnswerOptions>,
): Promise<boolean> {
  const { askConsent, title, message, signal } = options;
  try {
    return (await askConsent({ title, message, signal })) === true;
  } catch {
    return false;
  }
}

/**
 * Asks a person to allow a risky command.
 *
 * Answers `false` for a refusal, a failed question, the end of the step, or no
 * answer within 60 seconds. The question's own signal then aborts.
 */
export function getConsentAnswer(
  options: Readonly<GetConsentAnswerOptions>,
): Promise<boolean> {
  const { signal } = options;
  const questionController = new AbortController();
  return new Promise<boolean>((resolve) => {
    const finish = (isApproved: boolean): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", refuse);
      questionController.abort();
      resolve(isApproved);
    };
    const refuse = (): void => {
      finish(false);
    };
    const timer = setTimeout(refuse, CONSENT_TIMEOUT_MS);
    if (signal.aborted) {
      refuse();
      return;
    }
    signal.addEventListener("abort", refuse, { once: true });
    void _askSafely({ ...options, signal: questionController.signal }).then(
      finish,
    );
  });
}
