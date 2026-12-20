/**
 * toastgate.mjs - which CLI toasts go out, by `notifications` and `notifyMode`.
 * Kept apart from cli.mjs so the rules can be tested with injected functions.
 *   accountsToast: a "done" toast. Off with notifications:false or notifyMode 'failures';
 *     with notifyMode 'needs-you' only a toast that needs the user (needsUser) goes out.
 *   connectorToast: the connector alert. Honours `notifications` only (a failure alert is never a "done" toast).
 */

/** @param {() => object} getCfg  @param {Function} notifyFn */
export function makeToasts(getCfg, notifyFn) {
  return {
    accountsToast(title, body, { needsUser = false } = {}) {
      const c = getCfg();
      if (c.notifications === false || c.notifyMode === 'failures' || (c.notifyMode === 'needs-you' && !needsUser)) return;
      notifyFn(title, body, { tag: 'accounts' });
    },
    connectorToast(title, body) {
      if (getCfg().notifications === false) return;
      notifyFn(title, body, { persist: true, tag: 'connectors' });
    },
  };
}
