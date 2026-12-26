import type { ReactNode } from 'react';

export const NO_ANSWER = 'No answer from ZeroFrame';

/** The one grey state for everything that is only known while the engine answers. */
export function NoAnswerNote() {
  return (
    <div className="zf-no-answer" role="status">
      <span className="dot" />
      {NO_ANSWER}
    </div>
  );
}

/** Old states go out of sight, but stay mounted, so half-typed texts are still there when the engine is back. */
export function WhileEngineAnswers(props: { engineLost: boolean; children: ReactNode; quiet?: boolean }) {
  return (
    <>
      {props.engineLost && !props.quiet && <NoAnswerNote />}
      <div style={{ display: props.engineLost ? 'none' : 'contents' }}>{props.children}</div>
    </>
  );
}