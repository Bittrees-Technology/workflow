import React, {useId, useLayoutEffect, useRef, useState} from 'react';
import {X} from 'lucide-react';

function trapTab(event) {
  if (event.key !== 'Tab' || event.defaultPrevented) return;
  const dialog = event.currentTarget;
  // Recheck each time since steps, disclosures and disabled actions can change.
  const controls = Array.from(dialog.querySelectorAll(
    'button, a[href], input, select, textarea, summary, [tabindex]'
  )).filter(node => node.tabIndex >= 0 && !node.matches(':disabled') &&
    node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden');
  const first = controls[0], last = controls.at(-1);
  if (!controls.includes(document.activeElement) ||
      document.activeElement === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}

export default function Dialog({title, description, drawerBadge, intro, busy, close, children}) {
  const ref = useRef(null), heading = useRef(null);
  const titleId = useId(), descriptionId = useId();
  const [blocked, setBlocked] = useState(false);
  const drawer = Boolean(drawerBadge);
  const variant = drawer ? 'drawer' : 'modal';

  useLayoutEffect(() => {
    const dialog = ref.current;
    const trigger = document.activeElement;
    // showModal makes the rest of the document inert, including an underlying drawer.
    heading.current.autofocus = true;
    dialog.showModal();
    document.body.classList.add('workflow-dialog-open');
    heading.current.focus({preventScroll: true});
    return () => {
      dialog.close();
      if (!document.querySelector('.shell dialog[open]')) document.body.classList.remove('workflow-dialog-open');
      if (trigger?.isConnected) trigger.focus({preventScroll: true});
    };
  }, []);

  function keepFocus() {
    const active = document.activeElement;
    if (!ref.current.contains(active) || active.matches(':disabled')) heading.current.focus();
  }

  useLayoutEffect(() => {
    if (!busy) setBlocked(false);
    else keepFocus();
  }, [busy]);

  function cancel(event) {
    event.preventDefault();
    if (!busy) return close();
    keepFocus();
    setBlocked(true);
  }

  const label = <h2 id={titleId} ref={heading} tabIndex={-1}>{title}</h2>;
  return <dialog ref={ref} className={variant + '-backdrop'} aria-modal="true"
    aria-labelledby={titleId} aria-describedby={description ? descriptionId : undefined}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing && !event.defaultPrevented) cancel(event);
      else trapTab(event);
    }}
    onCancel={cancel}
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <section className={variant}>
      <div className={drawer ? 'drawer-top' : 'modal-heading'}>
        {drawerBadge || label}
        <button type="button" className="icon-button" aria-label={drawer ? 'Close workflow' : 'Close dialog'} onClick={close}>
          <X size={drawer ? 21 : 20}/>
        </button>
      </div>
      {drawer && label}
      {intro}
      {description && <p id={descriptionId} className={drawer ? 'drawer-description' : undefined}>{description}</p>}
      <span className="visually-hidden" role="status">{blocked && busy ? 'Please wait for the current request to finish before closing with Escape.' : ''}</span>
      {children}
    </section>
  </dialog>;
}
