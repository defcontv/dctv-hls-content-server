/* Player bootstrap.
 *
 * Holds this browser's capacity slot for as long as the page is open, and
 * drives playback through hls.js (or the browser's native HLS on Safari/iOS).
 * No build step, no framework — this has to work on whatever laptop or phone
 * someone brought to the venue.
 */
window.HCSPlayer = (function () {
  'use strict';

  var video;
  var overlay;
  var overlayTitle;
  var overlayBody;
  var overlayLogo;
  var pipButton;
  var pipNote;
  var hls = null;
  var opts = null;
  var heartbeatTimer = null;
  var retryTimer = null;
  var released = false;

  /* The viewer asked for the pop-out and hasn't taken it back, and: we closed
     their pop-out ourselves on the way to a retry, so it owes them a re-open.
     See the pop-out section below. */
  var wantsPip = false;
  var pipTornDown = false;

  /* One wording for "this stream isn't broadcasting", shared by every path that
     can discover it: the server already knowing at render time, hls.js's first
     failed playlist fetch, and Safari's native <video> error. */
  var UNAVAILABLE_TITLE = 'Stream unavailable';
  var UNAVAILABLE_BODY = 'This stream is not broadcasting right now. Retrying…';

  /* Why the overlay is up, or null when it isn't.

     The overlay is opaque — inset:0 over the whole frame, carrying the banner
     artwork — so whatever put it there owns the picture until something takes
     it down. Some reasons are disproved by playback simply continuing, and
     some are not: a stream that turns out to be fine disproves 'unavailable',
     and a viewer who pressed play disproves 'autoplay', but neither says
     anything about a capacity queue or a browser that cannot play HLS at all.
     onProgress() clears only the first kind. */
  var overlayReason = null;
  var CLEARED_BY_PLAYBACK = { unavailable: true, autoplay: true };

  function showOverlay(title, body, withLogo, reason) {
    if (!overlay) return;
    overlayTitle.textContent = title;
    overlayBody.textContent = body || '';
    if (overlayLogo) overlayLogo.hidden = !withLogo;
    overlay.hidden = false;
    overlayReason = reason || 'other';
    // This overlay is DOM, so it can't follow a popped-out viewer. The OS media
    // panel can — see setNowPlaying().
    setNowPlaying(title);
  }

  /* Every route to "nothing is broadcasting" lands here, so the mark and
     the wording stay in one place. Callers pass a body only when they know
     something more specific than the default. */
  function showUnavailable(body) {
    showOverlay(UNAVAILABLE_TITLE, body || UNAVAILABLE_BODY, true, 'unavailable');
  }

  function hideOverlay() {
    if (overlay) overlay.hidden = true;
    overlayReason = null;
    setNowPlaying(null);
  }

  /* Media actually reached the element, so the stream is demonstrably working.

     This is the only thing that takes down an overlay raised by a transient
     error. hls.js reports the first few failed playlist loads as NON-fatal and
     retries underneath; we surface those immediately rather than leave the
     viewer on an unexplained poster, which is right — but it used to mean a
     blip that hls.js recovered from in one retry left "Stream unavailable"
     covering healthy video for the rest of the session. MANIFEST_PARSED does
     not fire again on a level reload, so nothing cleared it; audio kept
     playing under an opaque banner. */
  function onProgress() {
    if (CLEARED_BY_PLAYBACK[overlayReason]) hideOverlay();
    restorePip();
  }

  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      credentials: 'same-origin',
    });
  }

  /* ---- capacity slot ------------------------------------------------ */

  function claim() {
    return post('/api/session/claim', { streamId: opts.streamId }).then(function (res) {
      if (res.status === 503) {
        return res.json().then(function (data) {
          return { ok: false, retryAfter: data.retryAfter || 15, max: data.max };
        });
      }
      if (!res.ok) return { ok: false, retryAfter: 15 };
      return res.json();
    });
  }

  function atCapacity(retryAfter) {
    stopPlayback();
    showOverlay(
      'At capacity',
      'Every viewer slot is in use. Holding your place — this will start on its own when one frees up.',
      false,
      'capacity',
    );
    clearTimeout(retryTimer);
    retryTimer = setTimeout(function () {
      claim().then(function (result) {
        if (result.ok) {
          hideOverlay();
          updateStatus(result.stream);
          startPlayback();
          startHeartbeat();
        } else {
          atCapacity(result.retryAfter);
        }
      });
    }, (retryAfter || 15) * 1000);
  }

  function startHeartbeat() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(function () {
      post('/api/session/heartbeat').then(function (res) {
        if (res.status === 409) {
          // Slot expired (laptop was asleep, wifi dropped). Ask for it back.
          return claim().then(function (result) {
            if (result.ok) updateStatus(result.stream);
            else atCapacity(result.retryAfter);
          });
        }
        return res.json().then(function (data) { updateStatus(data.stream); });
      }).catch(function () {
        /* transient network blip — the next tick will retry */
      });
    }, (opts.heartbeatSeconds || 15) * 1000);
  }

  function release() {
    if (released) return;
    released = true;
    clearInterval(heartbeatTimer);
    if (navigator.sendBeacon) {
      navigator.sendBeacon('/api/session/release', new Blob([], { type: 'text/plain' }));
    } else {
      post('/api/session/release');
    }
  }

  /* ---- playback ------------------------------------------------------ */

  function stopPlayback() {
    /* Emptying the source drops the element out of Picture-in-Picture, so every
       recovery from a fatal error would otherwise quietly close a pop-out the
       viewer is watching from another window. Noted here so restorePip() can
       put it back, and so onPipLeave() doesn't read it as the viewer declining
       the feature. */
    if (inPip()) pipTornDown = true;

    if (hls) {
      hls.destroy();
      hls = null;
    }
    video.removeAttribute('src');
    video.load();
  }

  function startPlayback() {
    if (window.Hls && window.Hls.isSupported()) {
      hls = new window.Hls({
        // The buffer is the only thing standing between a slow segment fetch
        // and a visible stall, so it wants to be at least a few segments deep.
        // Upstream segments run 8.3s nominal and as long as 16.7s, so the old
        // 20s target held barely two of them — one, on a long segment — and any
        // late fetch drained it. 60s takes everything the live window offers
        // (it carries 3 segments, ~25-33s) and keeps working unchanged if that
        // window is ever widened upstream.
        //
        // Retries stay conservative: a stream that has genuinely dropped
        // shouldn't have every viewer hammering the media server.
        maxBufferLength: 60,
        maxMaxBufferLength: 120,
        manifestLoadingMaxRetry: 4,
        levelLoadingMaxRetry: 4,
        fragLoadingMaxRetry: 6,
      });
      hls.on(window.Hls.Events.ERROR, onHlsError);
      hls.loadSource(opts.src);
      hls.attachMedia(video);
      hls.on(window.Hls.Events.MANIFEST_PARSED, function () {
        hideOverlay();
        play();
      });
      /* Buffering a fragment is the proof that recovery happened. It fires on
         every fragment, including while the element is still paused, so it
         beats waiting on `playing` alone. */
      hls.on(window.Hls.Events.FRAG_BUFFERED, onProgress);
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      // Safari / iOS play HLS natively; hls.js isn't supported there.
      video.src = opts.src;
      video.addEventListener('loadedmetadata', function () {
        hideOverlay();
        play();
      });
      video.addEventListener('error', function () {
        showUnavailable();
        scheduleReload();
      });
    } else {
      showOverlay('Playback not supported', 'This browser cannot play HLS video.', false, 'unsupported');
    }
  }

  function play() {
    var attempt = video.play();
    if (attempt && attempt.catch) {
      attempt.catch(function () {
        // Autoplay was blocked despite muting; the controls still work. Tagged
        // so that the viewer pressing play takes this down — it used to sit
        // there over video they had already started.
        showOverlay('Press play to start', 'Your browser blocked autoplay.', false, 'autoplay');
      });
    }
  }

  /* The playlist itself never loaded — nothing is being broadcast — as opposed
     to a segment dropping out of a stream that was already playing. */
  function isStreamMissing(data) {
    switch (data.details) {
      case 'manifestLoadError':
      case 'manifestLoadTimeOut':
      case 'manifestParsingError':
      case 'levelLoadError':
      case 'levelEmptyError':
        return true;
      default:
        return false;
    }
  }

  function onHlsError(_event, data) {
    var status = data.response && data.response.code;

    /* hls.js knows the playlist is missing on its first attempt but doesn't
       flag it fatal until the whole retry ladder is spent — roughly 15s of
       poster with no explanation. Say so on that first failure instead. The
       retries still run underneath, and MANIFEST_PARSED clears this. A 503 is
       capacity, not a missing stream, and is handled below. */
    var missing = isStreamMissing(data) && status !== 503;
    if (missing) showUnavailable();

    if (!data.fatal) return;

    if (status === 503) {
      atCapacity(15);
      return;
    }

    switch (data.type) {
      case window.Hls.ErrorTypes.NETWORK_ERROR:
        // "Lost contact" is for a stream that was playing and dropped; if the
        // playlist never loaded, the wording above is the accurate one.
        if (!missing) {
          showUnavailable('Lost contact with the stream. Retrying…');
        }
        scheduleReload();
        break;
      case window.Hls.ErrorTypes.MEDIA_ERROR:
        hls.recoverMediaError();
        break;
      default:
        showOverlay('Playback error', 'Reloading the stream…', false, 'unavailable');
        scheduleReload();
    }
  }

  function scheduleReload() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(function () {
      stopPlayback();
      startPlayback();
    }, 8000);
  }

  /* ---- pop-out (Picture-in-Picture) ---------------------------------- */

  /* Someone watching a talk is usually doing something else as well — reading
     the schedule, taking notes, in another window entirely. Picture-in-Picture
     is the only thing the web platform offers that survives the browser being
     minimized: an OS-level window that floats above every other app.
     Deliberately the plain video kind, not documentPictureInPicture — that one
     would carry this page's chrome along with it but exists only in Chromium,
     and half the room is on a Mac or a phone. */

  function pipSupported() {
    if (!video || video.disablePictureInPicture) return false;
    if (document.pictureInPictureEnabled && video.requestPictureInPicture) return true;
    // Older Safari, and every iOS build, predate the standard API.
    return (
      typeof video.webkitSetPresentationMode === 'function' &&
      typeof video.webkitSupportsPresentationMode === 'function' &&
      video.webkitSupportsPresentationMode('picture-in-picture')
    );
  }

  function inPip() {
    if (!video) return false;
    return (
      document.pictureInPictureElement === video ||
      video.webkitPresentationMode === 'picture-in-picture'
    );
  }

  /* Both always hand back a promise, including for the WebKit path, which is
     synchronous and throws rather than rejecting. Every caller here is prepared
     for a refusal — being turned down for want of a user gesture is a normal
     outcome, not an error worth breaking a `timeupdate` handler over. */
  function enterPip() {
    try {
      if (inPip()) return Promise.resolve();
      if (video.requestPictureInPicture) return video.requestPictureInPicture();
      if (typeof video.webkitSetPresentationMode === 'function') {
        video.webkitSetPresentationMode('picture-in-picture');
        return Promise.resolve();
      }
      return Promise.reject(new Error('no picture-in-picture here'));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  function exitPip() {
    try {
      if (!inPip()) return Promise.resolve();
      if (document.pictureInPictureElement && document.exitPictureInPicture) {
        return document.exitPictureInPicture();
      }
      video.webkitSetPresentationMode('inline');
      return Promise.resolve();
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /* Safari pops the video back out by itself whenever the window is hidden or
     minimized, but only while this is set. Armed when the viewer first uses the
     button rather than at load: a floating window appearing the first time
     someone tabs away from a page they left open all day, having never asked
     for one, is the wrong default. */
  function armAutoPip(on) {
    if (video && 'autoPictureInPicture' in video) video.autoPictureInPicture = on;
  }

  /* Driven by the browser's own enter/leave events rather than by the click, so
     the label still tells the truth when the pop-out is closed from its own
     window, from Chrome's controls menu, or by stopPlayback() below. */
  function syncPipButton() {
    if (!pipButton) return;
    var out = inPip();
    pipButton.textContent = out ? 'Return to page' : 'Pop out';
    pipButton.setAttribute('aria-pressed', out ? 'true' : 'false');
  }

  function onPipLeave() {
    // Closing it by hand is the viewer saying they're done with the pop-out;
    // stopPlayback() closing it says nothing about what they want.
    if (!pipTornDown) {
      wantsPip = false;
      armAutoPip(false);
    }
    syncPipButton();
  }

  function togglePip() {
    if (inPip()) {
      wantsPip = false;
      armAutoPip(false);
      exitPip().catch(syncPipButton);
      return;
    }
    pipTornDown = false;
    enterPip()
      .then(function () {
        wantsPip = true;
        armAutoPip(true);
        syncPipButton();
      })
      .catch(function () {
        // Refused (no user gesture left, or nothing decoded yet). The button
        // stays as it was, and the next click is a fresh gesture.
        wantsPip = false;
        syncPipButton();
      });
  }

  /* Media is flowing again after a reload that took the pop-out down with it.
     Put it back: the viewer is most likely looking at another window and would
     otherwise never learn it had gone. Chrome may refuse for want of a fresh
     click — then the button simply reads "Pop out" again, which is the honest
     state. Safari allows it, because auto-PiP is armed. */
  function restorePip() {
    if (!pipTornDown || !wantsPip || inPip()) return;
    pipTornDown = false; // one attempt per teardown, not one per timeupdate
    enterPip()
      .then(syncPipButton)
      .catch(function () {
        wantsPip = false;
        syncPipButton();
      });
  }

  /* What the pop-out viewer can still read.
     Picture-in-Picture carries video frames and nothing else — the overlay is
     DOM and stays behind on the page — so a stream that drops while someone has
     the browser minimized would just freeze on its last frame. The OS media
     panel is the one surface that follows them out, so the overlay's wording is
     mirrored into it. Only rewritten when the wording actually changes: the
     unavailable overlay is raised on every failed playlist fetch, and each new
     MediaMetadata re-fetches the artwork. */
  var nowPlaying = null;
  function setNowPlaying(text) {
    var siteTitle = (opts && opts.siteTitle) || 'Live Streams';
    var label = text || (opts && opts.title) || siteTitle;
    if (label === nowPlaying) return;
    if (!navigator.mediaSession || !window.MediaMetadata) return;
    nowPlaying = label;
    navigator.mediaSession.metadata = new window.MediaMetadata({
      title: label,
      artist: siteTitle,
      artwork: [
        { src: '/static/img/logo-square.svg', sizes: '160x160', type: 'image/svg+xml' },
      ],
    });
  }

  /* The control and the sentence explaining it are one thing, and appear
     together or not at all — see the note in watch.ejs. */
  function revealPipControls() {
    pipButton.hidden = false;
    if (pipNote) pipNote.hidden = false;
  }

  function setupPip() {
    pipButton = document.getElementById('pip-toggle');
    pipNote = document.getElementById('pip-note');
    if (!pipButton) return;
    syncPipButton(); // the label is this code's to own, not the template's

    if (pipSupported()) {
      revealPipControls();
    } else {
      /* iOS answers webkitSupportsPresentationMode() only once the element has
         metadata, so ask again after the first load rather than deciding at
         page load and hiding the button from a phone that supports it. */
      video.addEventListener('loadedmetadata', function () {
        if (pipSupported()) revealPipControls();
      });
    }

    pipButton.addEventListener('click', togglePip);
    video.addEventListener('enterpictureinpicture', syncPipButton);
    video.addEventListener('leavepictureinpicture', onPipLeave);
    // Safari's own signal, fired for both directions.
    video.addEventListener('webkitpresentationmodechanged', function () {
      if (inPip()) syncPipButton();
      else onPipLeave();
    });

    /* Chrome's automatic pop-out. It fires this when the tab is hidden, but
       only for pages it already trusts to do it — an installed PWA, or one
       capturing camera or screen — so on a plain tab the button remains the way
       in, and the window it opens then stays up through a minimize. Browsers
       that don't know the action name throw on it. */
    if (navigator.mediaSession && navigator.mediaSession.setActionHandler) {
      try {
        navigator.mediaSession.setActionHandler('enterpictureinpicture', function () {
          wantsPip = true;
          enterPip().then(syncPipButton).catch(function () {});
        });
      } catch (_err) {
        /* not a Chromium build — the button covers this */
      }
    }
  }

  /* ---- live badge and viewer count ----------------------------------- */

  /* Fed by the claim and heartbeat replies rather than its own polling loop:
     the heartbeat has to happen anyway, so the count costs no extra requests. */
  function updateStatus(stream) {
    if (!stream) return;

    var badge = document.getElementById('stream-state');
    if (badge) {
      badge.textContent =
        stream.state === 'live' ? 'LIVE' : stream.state === 'offline' ? 'OFFLINE' : '…';
      badge.className = 'badge badge-' + stream.state;
    }

    var number = document.getElementById('viewer-number');
    if (number && typeof stream.viewers === 'number') {
      number.textContent = stream.viewers;
    }
  }

  /* ---- entry point --------------------------------------------------- */

  function start(options) {
    opts = options;
    video = document.getElementById('player');
    overlay = document.getElementById('overlay');
    overlayTitle = document.getElementById('overlay-title');
    overlayBody = document.getElementById('overlay-body');
    overlayLogo = document.getElementById('overlay-logo');

    /* Bound once, here rather than in startPlayback(), because scheduleReload()
       calls that again on every recovery and listeners on the element would
       stack up. Covers Safari's native HLS, which has no FRAG_BUFFERED, and
       backs up the hls.js path for anything that resumes without a new
       fragment — coming back from a stall mid-buffer, or the viewer pressing
       play after autoplay was blocked. */
    video.addEventListener('playing', onProgress);
    video.addEventListener('timeupdate', onProgress);

    setupPip();
    setNowPlaying(null);

    /* The server polls stream health and already knew the answer when it
       rendered this page. If it said offline, show that now rather than making
       the viewer wait on claim() plus a failed playlist fetch to learn it
       again. startPlayback() still runs, and clears this if the stream is back. */
    if (opts.state === 'offline') showUnavailable();

    // The page render already claimed a slot; this confirms it and gets us the
    // heartbeat cadence the server actually wants.
    claim().then(function (result) {
      if (!result.ok) {
        atCapacity(result.retryAfter);
        return;
      }
      if (result.heartbeatSeconds) opts.heartbeatSeconds = result.heartbeatSeconds;
      updateStatus(result.stream);
      startHeartbeat();
      startPlayback();
    });

    window.addEventListener('pagehide', release);
    window.addEventListener('beforeunload', release);
  }

  return { start: start };
})();
