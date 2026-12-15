/* The preview flag. Anyone who opens the site with ?version=2 is sent to the next version
 * of the room, at /v2/. Everyone else gets this page exactly as before: this script does
 * nothing unless the flag is present. */
(function () {
  try {
    if (new URLSearchParams(location.search).get('version') === '2') location.replace('/v2/' + location.hash);
  } catch (_) { /* an old browser keeps the current page */ }
})();
