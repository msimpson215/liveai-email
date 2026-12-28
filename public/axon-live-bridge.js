/* GPT-Live bridge. Existing pages keep their Realtime-shaped calls.
   This file turns those calls into a GPT-Live-1.2 session with GPT-6.2 Sol
   delegation, live transcripts, typed input, and open-mic interruptions. */
(function (global) {
  'use strict';

  var lastSessionUrl = '';
  var lastGreeting = '';
  var liveHistory = [];
  var origFetch = global.fetch.bind(global);
  var OrigPC = global.RTCPeerConnection;
  if (!OrigPC) return;

  function remember(role, text) {
    var t = String(text || '').trim();
    if (!t) return;
    liveHistory.push({ role: role === 'assistant' ? 'assistant' : 'user', text: t.slice(0, 1500) });
    if (liveHistory.length > 16) liveHistory.splice(0, liveHistory.length - 16);
  }

  function sessionBodyFromUrl(sdp) {
    var q = '';
    try { q = (lastSessionUrl.split('?')[1] || ''); } catch (e) {}
    var params = new URLSearchParams(q);
    var body = { sdp: String(sdp || '') };
    params.forEach(function (value, key) { body[key] = value; });
    var history = liveHistory.slice();
    try {
      if (global.AxonVoice && typeof global.AxonVoice.history === 'function') {
        var extra = global.AxonVoice.history() || [];
        if (extra.length) history = extra;
      }
    } catch (e) {}
    body.history = history;
    return body;
  }

  global.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.indexOf('/session') !== -1 && url.indexOf('/api/') === -1) {
      lastSessionUrl = url;
      return origFetch(input, init).then(function (response) {
        var copy = response.clone();
        copy.json().then(function (data) {
          if (data && data.greeting) lastGreeting = String(data.greeting);
        }).catch(function () {});
        return response;
      });
    }
    if (url.indexOf('api.openai.com/v1/realtime/calls') !== -1 || url.indexOf('api.openai.com/v1/realtime?') !== -1) {
      var sdp = init && init.body ? init.body : '';
      global.__axonLiveActive = true;
      return origFetch('/api/live', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sessionBodyFromUrl(sdp))
      }).then(function (response) {
        return response.json().then(function (data) {
          if (!response.ok || !data.transport || !data.transport.sdp) {
            var err = (data && data.error) || 'The voice could not start.';
            return new Response(err, { status: response.status || 502 });
          }
          if (data.greet && !/^Greet the visitor/i.test(data.greet)) lastGreeting = data.greet;
          return new Response(data.transport.sdp, {
            status: 200,
            headers: { 'Content-Type': 'application/sdp' }
          });
        });
      });
    }
    return origFetch(input, init);
  };

  var trackDesc = Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, 'enabled');
  if (trackDesc && trackDesc.set) {
    Object.defineProperty(MediaStreamTrack.prototype, 'enabled', {
      configurable: true,
      enumerable: trackDesc.enumerable,
      get: function () { return trackDesc.get.call(this); },
      set: function (value) {
        if (this.kind === 'audio' && global.__axonLiveActive && !(global.document && global.document.hidden)) {
          return trackDesc.set.call(this, true);
        }
        return trackDesc.set.call(this, value);
      }
    });
  }

  function wrapChannel(dc) {
    if (!dc || dc.__axonLiveWrapped) return dc;
    dc.__axonLiveWrapped = true;
    var listeners = [];
    var started = false;
    var pendingGreeting = false;
    var userBuf = '';
    var aiBuf = '';
    var userTimer = 0;
    var aiTimer = 0;
    var spoke = false;

    function emit(obj) {
      var ev = { data: JSON.stringify(obj) };
      listeners.forEach(function (fn) {
        try { fn(ev); } catch (e) {}
      });
      if (typeof dc.onmessage === 'function') {
        try { dc.onmessage(ev); } catch (e) {}
      }
    }

    function sendLive(obj) {
      try { nativeSend(JSON.stringify(obj)); } catch (e) {}
    }

    function flushUser() {
      userTimer = 0;
      var text = userBuf.trim();
      userBuf = '';
      if (!text) return;
      remember('user', text);
      emit({ type: 'input_audio_buffer.speech_started' });
      emit({ type: 'input_audio_buffer.speech_stopped' });
      emit({ type: 'conversation.item.input_audio_transcription.completed', transcript: text });
    }

    function flushAi() {
      aiTimer = 0;
      var text = aiBuf.trim();
      if (!text) return;
      remember('assistant', text);
      emit({ type: 'response.output_audio_transcript.done', transcript: text });
      emit({ type: 'response.audio_transcript.done', transcript: text });
      emit({ type: 'response.done', response: { status: 'completed' } });
      aiBuf = '';
      spoke = false;
    }

    function greetIfNeeded() {
      if (!started || !pendingGreeting) return;
      pendingGreeting = false;
      var line = String(lastGreeting || '').trim();
      if (!line) return;
      sendLive({
        type: 'session.commentary.append',
        event_id: 'greet_' + Date.now(),
        delegation_id: null,
        content: 'Say exactly this once, warmly, then stop and wait: "' + line + '"'
      });
    }

    var nativeSend = dc.send.bind(dc);
    dc.send = function (payload) {
      var msg = null;
      try { msg = JSON.parse(payload); } catch (e) { return nativeSend(payload); }
      var type = msg && msg.type;
      if (type === 'session.update' || type === 'response.cancel' || type === 'conversation.item.truncate' || type === 'input_audio_buffer.commit') {
        return;
      }
      if (type === 'conversation.item.create') {
        var item = msg.item || {};
        var text = '';
        (item.content || []).forEach(function (part) { if (part && part.text) text += part.text; });
        text = String(text || '').trim();
        if (!text) return;
        if (item.role === 'assistant' || /line dropped|do not greet/i.test(text)) return;
        sendLive({
          type: 'session.thinking.append',
          event_id: 'typed_' + Date.now(),
          delegation_id: null,
          content: 'The caller typed "' + text.replace(/"/g, '') + '". Reply aloud now.'
        });
        remember('user', text);
        return;
      }
      if (type === 'response.create') {
        var instructions = msg.response && msg.response.instructions ? String(msg.response.instructions) : '';
        if (instructions) {
          var match = instructions.match(/"([^"]+)"/);
          if (match) lastGreeting = match[1];
        }
        pendingGreeting = !liveHistory.length;
        greetIfNeeded();
        return;
      }
      return nativeSend(payload);
    };

    var nativeAdd = dc.addEventListener.bind(dc);
    dc.addEventListener = function (name, fn, opts) {
      if (name === 'message' && typeof fn === 'function') {
        listeners.push(fn);
        return;
      }
      return nativeAdd(name, fn, opts);
    };

    nativeAdd('message', function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === 'session.started') {
        started = true;
        global.__axonLiveActive = true;
        greetIfNeeded();
        return;
      }
      if (msg.type === 'session.input_transcript.delta' && msg.delta) {
        userBuf += msg.delta;
        clearTimeout(userTimer);
        userTimer = setTimeout(flushUser, 900);
        return;
      }
      if (msg.type === 'session.output_transcript.delta' && msg.delta) {
        if (!spoke) {
          spoke = true;
          emit({ type: 'response.created' });
          emit({ type: 'output_audio_buffer.started' });
        }
        aiBuf += msg.delta;
        emit({ type: 'response.output_audio_transcript.delta', delta: msg.delta });
        emit({ type: 'response.audio_transcript.delta', delta: msg.delta });
        clearTimeout(aiTimer);
        aiTimer = setTimeout(flushAi, 1200);
        return;
      }
      if (msg.type === 'error') {
        emit(msg);
      }
    });

    nativeAdd('close', function () {
      global.__axonLiveActive = false;
    });

    return dc;
  }

  global.RTCPeerConnection = function (config) {
    var pc = new OrigPC(config);
    var nativeCreate = pc.createDataChannel.bind(pc);
    pc.createDataChannel = function (label, opts) {
      return wrapChannel(nativeCreate(label, opts));
    };
    pc.addEventListener('connectionstatechange', function () {
      if (pc.connectionState === 'closed' || pc.connectionState === 'failed') {
        global.__axonLiveActive = false;
      }
    });
    return pc;
  };
  global.RTCPeerConnection.prototype = OrigPC.prototype;
})(window);
