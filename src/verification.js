'use strict';
const { protectionError } = require('./send-protection.js');
const duration = 60000;

// Only the driver can confirm that the original reply is still attached.
async function waitForVerification({ ticket, now, sleep, check, probe }) {
  const guard = () => {
    if (ticket.cancelled || now() >= ticket.until) throw protectionError('CHAT_CAPTCHA_REQUIRED');
    check();
  };
  // A stalled CDP call must not hold the waiter or the queue past the deadline.
  let timer;
  const cancelled = new Promise((_, reject) => {
    ticket.cancel = () => {
      ticket.cancelled = true;
      reject(protectionError('CHAT_CAPTCHA_REQUIRED'));
    };
    timer = setTimeout(ticket.cancel, Math.max(0, ticket.until - now()));
  });
  try {
    for (;;) {
      guard();
      await Promise.race([sleep(Math.min(500, ticket.until - now())), cancelled]);
      guard();
      const ready = await Promise.race([probe(), cancelled]);
      guard();
      if (ready) return;
    }
  } finally {
    clearTimeout(timer);
    delete ticket.cancel;
  }
}

// The waiting request keeps its ticket even after the original stream ends.
// Admission and cancellation refer to the same deadline, including at equality.
function verificationQueue(notify, now = Date.now) {
  let current;
  function finish(id, success = false) {
    if (!current || current.id !== id || current.result !== undefined) return;
    current.result = success && now() < current.until;
  }
  return {
    start({ id, until, streamId }) {
      if (current || !id || !(until > now())) return;
      current = { id, until, streamId };
      notify({ id, until });
    },
    finish,
    end(streamId, ok) {
      if (current?.streamId !== streamId) return;
      if (!ok || current.result !== true) current.result = false;
      current = undefined;
    },
    ticket: () => current,
    status() {
      if (current && current.result === undefined && now() < current.until)
        return { id: current.id, until: current.until };
      return null;
    },
    check(ticket, busy) {
      if (ticket && (ticket.result === false || now() >= ticket.until || (!busy && !ticket.result)))
        throw protectionError('QUEUE_UNSENT');
    }
  };
}
module.exports = { duration, verificationQueue, waitForVerification };
