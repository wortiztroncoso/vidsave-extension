/**
 * Content Script — lightweight.
 * Just sends the page title to background. All heavy extraction is done
 * by popup.js via chrome.scripting.executeScript (bypasses CSP).
 */
(function () {
  'use strict';

  function sendTitle() {
    let title = '';
    const og = document.querySelector('meta[property="og:title"]');
    if (og) title = og.content;
    if (!title) title = document.title.replace(/\s*on\s*Vimeo\s*$/i, '').trim();
    if (title) {
      chrome.runtime.sendMessage({ type: 'SET_TITLE', title }).catch(() => {});
    }
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    sendTitle();
  } else {
    document.addEventListener('DOMContentLoaded', sendTitle);
  }
})();
