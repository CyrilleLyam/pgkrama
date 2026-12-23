import { useApp } from '../state/store';
import { Modal } from './Modal';

export function ConfirmDialog() {
  const request = useApp((s) => s.confirmRequest);
  const answer = useApp((s) => s.answerConfirm);
  if (!request) return null;
  return (
    <Modal label={request.title} onClose={() => answer(false)} className="narrow" centered>
      <div className="modal-head">
        <h2>{request.title}</h2>
      </div>
      <div className="modal-body">
        <p className="review-note">{request.message}</p>
      </div>
      <div className="modal-foot">
        <div className="spacer" />
        <button className="btn" data-autofocus onClick={() => answer(false)}>
          Cancel
        </button>
        <button className={`btn ${request.danger ? 'danger' : 'primary'}`} onClick={() => answer(true)}>
          {request.confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
