import { Sheet } from '../next/Sheet';
import { Btn } from '../next/ui';

export interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  /** Red confirm button for something that removes data. */
  danger?: boolean;
}

/** The one question dialog of the Studio (instead of the browser's own confirm window). */
export function ConfirmDialog(props: { request: ConfirmRequest; onAnswer: (yes: boolean) => void }) {
  const { request, onAnswer } = props;
  return (
    <Sheet alert title={request.title} onClose={() => onAnswer(false)} width="29rem" describedBy="zf-confirm-message">
      <p id="zf-confirm-message" className="sh-text">{request.message}</p>
      <div className="sh-foot">
        <Btn data-autofocus onClick={() => onAnswer(false)}>Cancel</Btn>
        <Btn kind={request.danger ? undefined : 'primary'} className={request.danger ? 'bad' : ''} onClick={() => onAnswer(true)}>{request.confirmLabel}</Btn>
      </div>
    </Sheet>
  );
}
