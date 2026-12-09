try {
  window.__bootMe = fetch('/api/me', { cache: 'no-store' });
  window.__bootMe.catch(function () {});
} catch {}
try {
  var watchPath = /^\/watch\/([^/]+)\/?$/.exec(location.pathname);
  var watchName = watchPath && decodeURIComponent(watchPath[1]).trim().toLowerCase();
  if (watchName && /^[a-z0-9_-]{1,32}$/.test(watchName)) {
    var bootChat = { name: watchName, born: performance.now(), lines: fetch('/chat/' + watchName + '/before', { cache: 'no-store' }) };
    bootChat.lines.catch(function () {});
    window.__bootChat = bootChat;
  }
  if (watchName && /^[a-z0-9_-]{1,32}$/.test(watchName) && window.RTCPeerConnection) {
    var boot = { name: watchName, born: performance.now() };
    boot.grant = fetch('/api/streams/' + watchName + '/watch', { method: 'POST', signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined });
    boot.pc = new RTCPeerConnection();
    boot.videoTransceivers = [];
    for (var slot = 0; slot < 4; slot++) boot.videoTransceivers.push(boot.pc.addTransceiver('video', { direction: 'recvonly' }));
    boot.pc.addTransceiver('audio', { direction: 'recvonly' });
    boot.offer = boot.pc.createOffer().then(function (o) {
      return boot.pc.setLocalDescription(o);
    });
    boot.offer.then(function () {
      boot.offerAt = performance.now();
    }, function () {});
    boot.grant.catch(function () {});
    boot.ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    boot.ws.addEventListener('open', function () {
      boot.wsAt = performance.now();
    });
    window.__bootWatch = boot;
    setTimeout(function () {
      if (window.__bootWatch !== boot) return;
      delete window.__bootWatch;
      boot.ws.close();
      boot.pc.close();
    }, 10000);
  }
} catch {}
try {
  if (location.pathname === '/' || location.pathname === '/active') {
    var bootStreams = { born: performance.now(), response: fetch('/api/streams', { cache: 'no-store' }) };
    bootStreams.response.catch(function () {});
    window.__bootStreams = bootStreams;
  }
} catch {}
