/**
 * Proxima — ChatGPT Engine v4.1.0
 * Runs inside chatgpt.com BrowserView context. Uses session cookies for auth,
 * solves SHA3-512 proof-of-work challenges, and streams responses via SSE.
 * Requires DOM access (navigator/screen) for proof-of-work challenges.
 */
(function() {
    if (window.__proximaChatGPT) return;

    var CHATGPT_BASE = 'https://chatgpt.com';
    // A deep review on the GPT-6.2 thinking lane can legitimately take longer than six
    // minutes. At 360000 the fetch aborted mid-generation, the API path reported a
    // failure, and the wrong-thread guard fired after the model had already started.
    // Match the supervisor/MCP 30-minute window instead.
    var TIMEOUT = 1800000;


    // ─── Attachment upload (in-page steps) ──────────
    // Captured 2026-09-25. Only these three touch chatgpt.com; the bytes go straight
    // to Azure from Node — see providers/chatgpt-upload.cjs for why.

    // Step 1: reserve the file and get a pre-signed blob URL back.
    async function createUpload(meta) {
        var token = await _getToken();
        var headers = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };
        if (_accountId) headers['ChatGPT-Account-Id'] = _accountId;
        var body = {
            file_name: meta.name,
            file_size: meta.size,
            use_case: 'multimodal',
            timezone_offset_min: new Date().getTimezoneOffset(),
            reset_rate_limits: false,
            supports_direct_azure_multipart: true,
            mime_type: meta.mime,
            entry_surface: 'chat_composer',
            selection_method: 'file_picker',
            client_resolved_mime_type: meta.mime,
            mime_resolution_source: 'filename_extension',
            store_in_library: true,
            library_persistence_mode: 'opportunistic'
        };
        var res = await fetch('/backend-api/files', {
            method: 'POST', credentials: 'include', headers: headers,
            body: JSON.stringify(body)
        });
        if (!res.ok) {
            var errTxt = await res.text();
            throw new Error('ChatGPT file create failed (' + res.status + '): ' + errTxt.slice(0, 300));
        }
        var j = await res.json();
        if (!j || !j.upload_url || !j.file_id) {
            throw new Error('ChatGPT file create returned no upload_url/file_id');
        }
        return { uploadUrl: j.upload_url, fileId: j.file_id };
    }

    // Step 3: tell the server the bytes have landed. The response is a stream of
    // file.processing.* events; the turn only needs it to have been accepted, so the
    // body is drained rather than parsed.
    async function finalizeUpload(meta) {
        var token = await _getToken();
        var headers = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };
        if (_accountId) headers['ChatGPT-Account-Id'] = _accountId;
        var res = await fetch('/backend-api/files/process_upload_stream', {
            method: 'POST', credentials: 'include', headers: headers,
            body: JSON.stringify({
                file_id: meta.fileId,
                use_case: 'multimodal',
                index_for_retrieval: false,
                file_name: meta.name,
                library_persistence_mode: 'opportunistic',
                entry_surface: 'chat_composer',
                metadata: {
                    store_in_library: true,
                    is_temporary_chat: false,
                    library_eligibility_reason: 'eligible',
                    is_project_thread: false
                },
                mime_type: meta.mime
            })
        });
        if (!res.ok) {
            var e1 = await res.text();
            throw new Error('ChatGPT finalize failed (' + res.status + '): ' + e1.slice(0, 300));
        }
        try { await res.text(); } catch (e) { }
        return true;
    }

    // Step 4: metadata. library_file_id belongs in the attachment descriptor; the rest
    // is informational. A failure here is NOT fatal — the turn can reference the file
    // without it, so the caller keeps going rather than losing an uploaded file.
    async function uploadedFileInfo(fileId) {
        var token = await _getToken();
        var headers = { 'Authorization': 'Bearer ' + token };
        if (_accountId) headers['ChatGPT-Account-Id'] = _accountId;
        var res = await fetch('/backend-api/files/' + encodeURIComponent(fileId) + '/simple',
            { credentials: 'include', headers: headers });
        if (!res.ok) return null;
        try { return await res.json(); } catch (e) { return null; }
    }

    // ─── Default model and effort ───────────────────
    // Captured from the live chatgpt.com picker. GPT-6 Pro on the Ultra lane sends:
    //
    //   model: 'gpt-6-pro'
    //   thinking_effort: 'ultra'
    //
    // Pro is the guaranteed Astra lane. GPT-6.2 (gpt-6-2-thinking at 'max') can serve
    // Sol on some surfaces, which is why Pro is first. If the account rejects 'ultra',
    // _prepareConversation retries with 'max' rather than failing the turn.
    //
    // The request goes to /backend-api/f/conversation after a
    // /backend-api/f/conversation/prepare call whose conduit_token rides back as
    // x-conduit-token. The old /backend-api/conversation endpoint silently downgraded
    // the gpt-6-* slugs to the 5.6 instant lane; that was the missing piece, not the
    // payload shape. Use the new endpoint for modern models and keep the old one as a
    // fallback for accounts/surfaces that reject it.
    //
    // /backend-api/models still lists -wm slugs (gpt-6.2-astra-wm and friends), but the
    // real picker does not send them. Do not substitute a slug that looks more "Astra":
    // gpt-6-pro is the slug the UI serves for that lane.
    var DEFAULT_MODEL = 'gpt-6-pro';
    var DEFAULT_EFFORT = 'ultra';
    // Engine failures that must not fall through to DOM typing or a silently
    // downgraded endpoint. provider-api.cjs records the prefix so main-v2 can throw.
    var TERMINAL = 'TERMINAL:';
    var _isGpt6Model = function (model) {
        return /^gpt-6(?:[.\-]|$)/i.test(String(model || ''));
    };

    // Efforts seen on the wire. 'ultra' is the GPT-6 Pro top lane; 'max' is the
    // GPT-6.2 "Extra High" lane. Not a closed list - it is what has been observed.
    var EFFORTS_SEEN = ['min', 'standard', 'extended', 'max', 'ultra'];

    // ─── State ───────────────────────────────────────
    var _conversationId = null;
    var _parentMessageId = null;
    var _cachedToken = null;
    var _tokenExpiry = 0;
    var _accountId = null;      // ChatGPT-Account-Id, needed to resolve image assets
    var _lastImages = [];       // generated images from the most recent turn
    // File ids attached BY US on the current turn. The stream echoes the user
    // message back, so without this an uploaded image is collected as though the
    // model had produced it — measured: the saved "generated" png was byte-identical
    // to the file just uploaded.
    var _turnUploadIds = [];

    // ─── SHA3-512 (pure JS, required for POW challenges) ───

    var SHA3 = (function() {
        var RC = [
            [0x00000001, 0x00000000], [0x00008082, 0x00000000], [0x0000808a, 0x80000000],
            [0x80008000, 0x80000000], [0x0000808b, 0x00000000], [0x80000001, 0x00000000],
            [0x80008081, 0x80000000], [0x00008009, 0x80000000], [0x0000008a, 0x00000000],
            [0x00000088, 0x00000000], [0x80008009, 0x00000000], [0x8000000a, 0x00000000],
            [0x8000808b, 0x00000000], [0x0000008b, 0x80000000], [0x00008089, 0x80000000],
            [0x00008003, 0x80000000], [0x00008002, 0x80000000], [0x00000080, 0x80000000],
            [0x0000800a, 0x00000000], [0x8000000a, 0x80000000], [0x80008081, 0x80000000],
            [0x00008080, 0x80000000], [0x80000001, 0x00000000], [0x80008008, 0x80000000]
        ];
        var ROTL = [
            [0,0],[1,0],[62,0],[28,0],[27,0],[36,0],[44,0],[6,0],[55,0],[20,0],
            [3,0],[10,0],[43,0],[25,0],[39,0],[41,0],[45,0],[15,0],[21,0],[8,0],
            [18,0],[2,0],[61,0],[56,0],[14,0]
        ];
        var PI = [0,10,20,5,15,16,1,11,21,6,7,17,2,12,22,23,8,18,3,13,14,24,9,19,4];

        function rot64(lo, hi, n) {
            if (n === 0) return [lo, hi];
            if (n < 32) return [(lo << n) | (hi >>> (32 - n)), (hi << n) | (lo >>> (32 - n))];
            n -= 32;
            return [(hi << n) | (lo >>> (32 - n)), (lo << n) | (hi >>> (32 - n))];
        }

        function keccakf(state) {
            var s = new Int32Array(50);
            for (var i = 0; i < 50; i++) s[i] = state[i];
            for (var round = 0; round < 24; round++) {
                var C = new Int32Array(10);
                for (var x = 0; x < 5; x++) {
                    C[x*2] = s[x*2]^s[(x+5)*2]^s[(x+10)*2]^s[(x+15)*2]^s[(x+20)*2];
                    C[x*2+1] = s[x*2+1]^s[(x+5)*2+1]^s[(x+10)*2+1]^s[(x+15)*2+1]^s[(x+20)*2+1];
                }
                for (var x = 0; x < 5; x++) {
                    var px = ((x+4)%5), nx = ((x+1)%5);
                    var d = rot64(C[nx*2], C[nx*2+1], 1);
                    var tlo = C[px*2]^d[0], thi = C[px*2+1]^d[1];
                    for (var y = 0; y < 25; y += 5) { s[(y+x)*2] ^= tlo; s[(y+x)*2+1] ^= thi; }
                }
                var B = new Int32Array(50);
                for (var i = 0; i < 25; i++) {
                    var r = rot64(s[i*2], s[i*2+1], ROTL[i][0]%64);
                    B[PI[i]*2] = r[0]; B[PI[i]*2+1] = r[1];
                }
                for (var y = 0; y < 25; y += 5) {
                    for (var x = 0; x < 5; x++) {
                        s[(y+x)*2] = B[(y+x)*2] ^ (~B[(y+(x+1)%5)*2] & B[(y+(x+2)%5)*2]);
                        s[(y+x)*2+1] = B[(y+x)*2+1] ^ (~B[(y+(x+1)%5)*2+1] & B[(y+(x+2)%5)*2+1]);
                    }
                }
                s[0] ^= RC[round][0]; s[1] ^= RC[round][1];
            }
            for (var i = 0; i < 50; i++) state[i] = s[i];
        }

        function sha3_512(message) {
            var rate = 72;
            var msgBytes = new TextEncoder().encode(message);
            var padLen = rate - (msgBytes.length % rate);
            var padded = new Uint8Array(msgBytes.length + padLen);
            padded.set(msgBytes);
            padded[msgBytes.length] = 0x06;
            padded[padded.length - 1] |= 0x80;
            var state = new Int32Array(50);
            for (var offset = 0; offset < padded.length; offset += rate) {
                for (var i = 0; i < rate; i += 4) {
                    var idx = (i/4);
                    if (idx < 50) {
                        state[idx] ^= (padded[offset+i]) | (padded[offset+i+1]<<8) | (padded[offset+i+2]<<16) | (padded[offset+i+3]<<24);
                    }
                }
                keccakf(state);
            }
            var hash = new Uint8Array(64);
            for (var i = 0; i < 64; i += 4) {
                var w = state[i/4];
                hash[i]=w&0xff; hash[i+1]=(w>>8)&0xff; hash[i+2]=(w>>16)&0xff; hash[i+3]=(w>>24)&0xff;
            }
            return Array.from(hash).map(function(b) { return b.toString(16).padStart(2,'0'); }).join('');
        }

        return { sha3_512: sha3_512 };
    })();

    // ─── POW Solver ─────────────────────────────────

    async function _solvePOW(seed, difficulty, scripts, dpl) {
        function encode(arr) {
            var json = JSON.stringify(arr);
            return btoa(String.fromCharCode.apply(null, new TextEncoder().encode(json)));
        }
        var startTime = performance.now();
        var navKeys = Object.keys(Object.getPrototypeOf(navigator));
        var pickRandom = function(arr) { return arr[Math.floor(Math.random() * arr.length)]; };

        var config = [
            navigator.hardwareConcurrency + screen.width + screen.height,
            new Date().toString(),
            (performance.memory && performance.memory.jsHeapSizeLimit) || 4294705152,
            0,
            navigator.userAgent,
            pickRandom(scripts || [null]),
            dpl || '',
            navigator.language,
            navigator.languages.join(','),
            0,
            pickRandom(navKeys) + '-' + navigator[pickRandom(navKeys)],
            pickRandom(Object.keys(document)),
            pickRandom(Object.keys(window)),
            performance.now(),
            crypto.randomUUID()
        ];

        for (var i = 1; i < 100000; i++) {
            // Yield to event loop periodically to avoid blocking UI
            if (i % 2000 === 0) await new Promise(function(r) { setTimeout(r, 10); });
            config[3] = i;
            config[9] = Math.round(performance.now() - startTime);
            var encoded = encode(config);
            var hash = SHA3.sha3_512(seed + encoded);
            if (hash.substring(0, difficulty.length) <= difficulty) {
                return encoded;
            }
        }
        return null;
    }

    // ─── Generated images ────────────────────────────
    // Image turns do NOT arrive as the assistant speaking. They come back as a separate
    // message whose author.role is "tool" (name is an opaque per-tool token), carrying
    // content_type "multimodal_text" and a single object part:
    //
    //   { content_type: "image_asset_pointer",
    //     asset_pointer: "sediment://file_0000...",   // NOT file-service://
    //     mime_type: "image/png", size_bytes, width, height,
    //     metadata: { dalle: {gen_id, ...}, generation: {...} } }
    //
    // So the reason images were silently lost was never the parts.join('') below — that
    // line is correct for text and simply never ran, because the author.role === 'assistant'
    // filter excluded the entire message first. Verified by capture, not inferred.
    var IMAGE_PART = 'image_asset_pointer';

    /** Pull asset pointers out of any message, whatever role it claims. */
    function collectImageParts(msg, into) {
        var c = msg && msg.content;
        if (!c || !c.parts || !c.parts.length) return;
        for (var i = 0; i < c.parts.length; i++) {
            var p = c.parts[i];
            if (!p || typeof p !== 'object' || p.content_type !== IMAGE_PART) continue;
            if (!p.asset_pointer) continue;
            // "sediment://file_abc" -> "file_abc". The scheme is decoration; the download
            // endpoint takes the bare id.
            var id = String(p.asset_pointer).replace(/^[a-z]+:\/\//i, '');
            // Ours, echoed back on the stream — not something the model generated.
            if (_turnUploadIds.indexOf(id) !== -1) continue;
            if (into.some(function (x) { return x.id === id; })) continue;
            var meta = p.metadata || {};
            into.push({
                id: id,
                assetPointer: p.asset_pointer,
                mimeType: p.mime_type || null,
                width: p.width || null,
                height: p.height || null,
                sizeBytes: p.size_bytes || null,
                genId: (meta.dalle && meta.dalle.gen_id) || (meta.generation && meta.generation.gen_id) || null
            });
        }
    }

    /**
     * Resolve one asset id to a fetchable URL.
     *
     * Needs the session's bearer — cookies alone return 404, which was measured, not
     * assumed. The URL it returns is self-contained and needs no auth at all, which is
     * what lets the main process download it without the token ever leaving this page.
     *
     * The returned URL EXPIRES in under three minutes (measured: worked immediately,
     * 403 "File stream access denied" after 173s). So it is resolved at the end of the
     * turn and handed straight over — never stored for later.
     */
    async function resolveImageUrl(fileId, conversationId) {
        var token = await _getToken();
        var url = '/backend-api/files/download/' + encodeURIComponent(fileId) +
            (conversationId ? '?conversation_id=' + encodeURIComponent(conversationId) + '&inline=true'
                            : '?inline=true');
        var headers = { 'Authorization': 'Bearer ' + token };
        if (_accountId) headers['ChatGPT-Account-Id'] = _accountId;
        var res = await fetch(url, { credentials: 'include', headers: headers });
        if (!res.ok) throw new Error('resolve ' + fileId + ' failed (' + res.status + ')');
        var j = await res.json();
        if (!j || !j.download_url) throw new Error('resolve ' + fileId + ' returned no download_url');
        return { downloadUrl: j.download_url, fileName: j.file_name || null, bytes: j.file_size_bytes || null };
    }

    /**
     * Read image pointers back out of a STORED conversation.
     *
     * This is not a fallback, it is the primary path for generation, and the measurement
     * says why: an image turn took 74.7s end to end (create_time to update_time) while the
     * streaming read returned after 30.6s with nothing. Catching the asset live means
     * racing a generator that is slower than the stream.
     *
     * Note the response SHAPE depends on the query string. With num_turns the payload is
     * `messages` — a flat array — NOT the `mapping` object the endpoint returns bare. A
     * parser written for `mapping` silently finds zero here, which is exactly what happened
     * on the first attempt.
     */
    async function fetchConversationImages(convId) {
        if (!convId) return { images: [], settled: false };
        var token = await _getToken();
        var headers = { 'Authorization': 'Bearer ' + token };
        if (_accountId) headers['ChatGPT-Account-Id'] = _accountId;
        var res = await fetch('/backend-api/conversations/' + encodeURIComponent(convId) +
            '?num_turns=10&include_has_versions=true', { credentials: 'include', headers: headers });
        if (!res.ok) throw new Error('conversation read failed (' + res.status + ')');
        var j = await res.json();
        var msgs = Array.isArray(j.messages) ? j.messages
                 : Object.keys(j.mapping || {}).map(function (k) { return j.mapping[k].message; });
        // ONLY the latest rendered output, never the whole conversation.
        //
        // This scanned every message and settled if ANY assistant text reply had ever
        // finished. Send a text question and then ask for an image in the same thread,
        // and the poll returns instantly on the OLD reply and reports no image —
        // measured, that is exactly what happened. Scanning everything would also
        // re-save an image generated several turns earlier as though it were new.
        //
        // `channel: "final"` marks a turn's rendered output, so the last such message is
        // this turn's: multimodal_text means an image landed, text means it answered in
        // prose and nothing is coming.
        // THE TURN BOUNDARY IS THE LAST USER MESSAGE. Everything after it belongs to
        // the turn being waited on; everything before it is history.
        //
        // Two earlier attempts got this wrong in the same direction. Scanning the whole
        // conversation settled on any past text reply. Taking the last channel:"final"
        // message settled on the PREVIOUS turn's reply, because while an image is still
        // generating this turn has produced no final message yet — so the newest one is
        // still the last answer. Measured tail at the moment of failure:
        //   [2] assistant text            final   <- the previous turn, wrongly used
        //   [3] user      text            null    <- the request being waited on
        //   [4] tool      multimodal_text final   <- did not exist yet
        var lastUser = -1;
        for (var i = 0; i < msgs.length; i++) {
            if (msgs[i] && msgs[i].author && msgs[i].author.role === 'user') lastUser = i;
        }
        var turn = msgs.slice(lastUser + 1);

        var found = [];
        var finals = [];
        for (var t = 0; t < turn.length; t++) {
            if (!turn[t]) continue;
            collectImageParts(turn[t], found);
            if (turn[t].channel === 'final') finals.push(turn[t]);
        }

        // Nothing final yet means the turn has not produced its output — keep waiting.
        // Settling here is what made both earlier versions give up early.
        var last = finals.length ? finals[finals.length - 1] : null;
        var lastCt = last && last.content && last.content.content_type;
        var settled = !!(last && lastCt === 'text');
        return { images: found, settled: settled };
    }

    /**
     * Wait for a generated image to land, then stop. Gives up quietly rather than
     * throwing: a turn with no image is the normal case, not an error.
     */
    async function awaitGeneratedImages(convId, deadlineMs) {
        var deadline = Date.now() + (deadlineMs || 150000);
        var everySeen = [];
        while (Date.now() < deadline) {
            var r;
            try { r = await fetchConversationImages(convId); }
            catch (e) { r = { images: [], settled: false }; }
            if (r.images.length) return r.images;
            // Answered in text with nothing generating — nothing to wait for.
            if (r.settled) return everySeen;
            await new Promise(function (ok) { setTimeout(ok, 5000); });
        }
        return everySeen;
    }

    /**
     * Fetch the asset bytes IN THE PAGE and hand them back base64.
     *
     * The download cannot be done from the main process. Measured on one signed URL, four
     * ways, seconds apart:
     *   in-page fetch WITH cookies        200
     *   in-page fetch WITHOUT cookies     200   <- so it is not the cookies
     *   plain node https                  403
     *   plain node + User-Agent + Referer 403   <- nor the headers
     *   electronNet on persist:chatgpt    403   <- nor Chromium's stack on the right session
     * The asset sits behind Cloudflare on chatgpt.com and only a request originating in
     * the page itself is accepted. So the bytes come back through executeJavaScript as
     * base64 rather than being fetched again outside.
     *
     * That costs ~4/3 the file size as a string over IPC, which is fine for an image and
     * would NOT be fine for video — hence the cap below rather than a blanket rule.
     */
    var IMAGE_BYTES_MAX = 12 * 1024 * 1024;

    async function fetchImageBase64(url) {
        var res = await fetch(url, { credentials: 'include' });
        if (!res.ok) throw new Error('asset fetch failed (' + res.status + ')');
        var buf = await res.arrayBuffer();
        if (buf.byteLength > IMAGE_BYTES_MAX) {
            throw new Error('asset is ' + buf.byteLength + ' bytes, over the ' +
                IMAGE_BYTES_MAX + ' transfer cap');
        }
        var bytes = new Uint8Array(buf);
        // Chunked: String.fromCharCode.apply over a megabyte of arguments blows the stack.
        var chunks = [];
        for (var i = 0; i < bytes.length; i += 8192) {
            chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)));
        }
        return { base64: btoa(chunks.join('')), byteLength: buf.byteLength };
    }

    // ─── Auth Token (cached 5 min) ──────────────────

    async function _getToken() {
        if (_cachedToken && Date.now() < _tokenExpiry) return _cachedToken;
        var res = await fetch('/api/auth/session', { credentials: 'include' });
        if (res.status === 429) throw new Error('Too many requests');
        if (res.status === 403) throw new Error('Cloudflare check required');
        if (!res.ok) throw new Error('Session failed (' + res.status + ')');
        var data = await res.json();
        if (!data.accessToken) throw new Error('Not logged in to ChatGPT');
        _cachedToken = data.accessToken;
        // The image-resolve endpoint wants this alongside the bearer. Same payload we
        // already fetch, so it costs nothing extra.
        if (data.account && data.account.id) _accountId = data.account.id;
        _tokenExpiry = Date.now() + 300000; // 5 min TTL
        return _cachedToken;
    }

    // ─── Page Scripts (needed for POW) ────────────────

    var _cachedScripts = null;
    var _cachedDpl = null;

    async function _getScriptsAndDpl() {
        if (_cachedScripts) return { scripts: _cachedScripts, dpl: _cachedDpl };
        try {
            var html = await fetch('/', { credentials: 'include' }).then(function(r) { return r.text(); });
            _cachedScripts = [];
            var m;
            var re = /src="([^"]*)"/g;
            while ((m = re.exec(html)) !== null) _cachedScripts.push(m[1]);
            var dplMatch = html.match(/dpl=([a-zA-Z0-9_-]+)/);
            _cachedDpl = dplMatch ? dplMatch[1] : '';
        } catch(e) {
            _cachedScripts = [null];
            _cachedDpl = '';
        }
        return { scripts: _cachedScripts, dpl: _cachedDpl };
    }

    // ─── Chat Requirements + POW ────────────────────

    async function _getRequirementsAndPOW(token) {
        var reqRes = await fetch('/backend-api/sentinel/chat-requirements', {
            method: 'POST',
            credentials: 'include',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + token
            },
            body: JSON.stringify({ conversation_mode_kind: 'primary_assistant' })
        });

        if (!reqRes.ok) return {};
        var req = await reqRes.json();
        var result = { requirementsToken: req.token || null };

        if (req.proofofwork && req.proofofwork.required) {
            var sd = await _getScriptsAndDpl();
            var powToken = await _solvePOW(req.proofofwork.seed, req.proofofwork.difficulty, sd.scripts, sd.dpl);
            if (powToken) result.proofToken = 'gAAAAAB' + powToken;
        }

        return result;
    }

    // ─── Conversation targeting ─────────────────────
    // ChatGPT threads are addressable by uuid. The engine used to keep the id only in
    // memory, so a tab reload silently started a new thread and an orchestrator lost its
    // supervisor. These helpers make a thread resumable from a bare uuid or a
    // https://chatgpt.com/c/<uuid> URL, the same contract ask_claude has.

    function normalizeConversationId(value) {
        if (!value) return null;
        var s = String(value).trim();
        var m = s.match(/\/c\/([0-9a-f-]{36})/i);
        if (m) return m[1];
        if (/^[0-9a-f-]{36}$/i.test(s)) return s;
        return null;
    }

    function _conversationIdFromUrl() {
        try {
            var m = String(location.pathname || '').match(/\/c\/([0-9a-f-]{36})/i);
            return m ? m[1] : null;
        } catch (e) {
            return null;
        }
    }

    function _latestMappingId(j) {
        if (!j || !j.mapping || typeof j.mapping !== 'object') return null;
        var best = null;
        for (var key in j.mapping) {
            if (!Object.prototype.hasOwnProperty.call(j.mapping, key)) continue;
            var node = j.mapping[key];
            if (!node) continue;
            var msg = node.message || {};
            if (!msg.id) continue;
            // Prefer the current leaf; otherwise the last assistant message is the
            // safest parent for the next turn.
            if (msg.author && msg.author.role === 'assistant') best = msg.id;
            else if (!best) best = msg.id;
        }
        return best;
    }

    async function _loadConversation(token, id) {
        var headers = { 'Authorization': 'Bearer ' + token };
        if (_accountId) headers['ChatGPT-Account-Id'] = _accountId;
        var res = await fetch('/backend-api/conversation/' + encodeURIComponent(id) +
            '?num_turns=10&include_has_versions=true', {
            credentials: 'include',
            headers: headers
        });
        if (!res.ok) {
            var text = await res.text().catch(function () { return ''; });
            var err = new Error('ChatGPT conversation load failed (' + res.status + '): ' +
                text.slice(0, 200));
            err.kind = res.status === 404 || res.status === 403 ? 'auth' : 'upstream';
            err.retryable = false;
            throw err;
        }
        return await res.json();
    }

    async function setConversation(value) {
        var id = normalizeConversationId(value);
        if (!id) {
            throw new Error('ChatGPT conversation id required (bare uuid or /c/<uuid> URL)');
        }
        var token = await _getToken();
        var info = await _loadConversation(token, id);
        var leaf = info && (info.current_node || _latestMappingId(info));
        if (!leaf) throw new Error('ChatGPT conversation has no current node: ' + id);
        _conversationId = id;
        _parentMessageId = leaf;
        console.log('[Proxima ChatGPT] pinned conversation ' + id + ' at ' + leaf);
        return { conversationId: id, parentMessageId: leaf };
    }

    async function conversationInfo(value) {
        var id = normalizeConversationId(value) || _conversationId;
        if (!id) return { conversationId: null, parentMessageId: _parentMessageId };
        var token = await _getToken();
        var info = await _loadConversation(token, id);
        return {
            conversationId: id,
            parentMessageId: info.current_node || _latestMappingId(info),
            title: info.title || null,
            createTime: info.create_time || null,
            updateTime: info.update_time || null
        };
    }

    // The current chat surface writes through /backend-api/f/conversation. It requires a
    // conduit token minted by /f/conversation/prepare; without it the server accepts the
    // request but silently serves the legacy 5.6 lane for gpt-6-* models.
    async function _prepareConversation(token, model, effort, conversationId, parentMessageId) {
        var body = {
            client_prepare_state: 'sent',
            action: 'next',
            history_and_training_disabled: false,
            model: model,
            parent_message_id: parentMessageId || 'client-created-root',
            timezone: (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'),
            timezone_offset_min: new Date().getTimezoneOffset(),
            model_response_contracts: [{ id: 'web.mica.v1' }],
            is_do_not_remember: false,
            local_function_names: ['local.continue_in_work'],
            client_prepare_dispatch: 'debounced',
            client_prepare_source: 'composer_editor_state'
        };
        if (conversationId) body.conversation_id = conversationId;
        if (effort) body.thinking_effort = effort;
        var headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token };
        if (_accountId) headers['ChatGPT-Account-Id'] = _accountId;
        async function postPrepare() {
            return await fetch('/backend-api/f/conversation/prepare', {
                method: 'POST',
                credentials: 'include',
                headers: headers,
                body: JSON.stringify(body)
            });
        }
        var res;
        try {
            res = await postPrepare();
        } catch (e) {
            // A missing conduit token is what causes the legacy endpoint to serve a
            // different model. For gpt-6 that downgrade must be visible, not silent.
            if (_isGpt6Model(model)) {
                throw new Error(TERMINAL + ' ChatGPT prepare request failed: ' +
                    String(e && e.message || e));
            }
            return null;
        }
        // 'ultra' is the GPT-6 Pro lane. If this account/surface has not enabled it,
        // fall back to the highest known universal effort rather than failing the turn.
        if (!res.ok && effort === 'ultra' && res.status === 400) {
            console.warn('[Proxima ChatGPT] thinking_effort "ultra" rejected; retrying with "max"');
            body.thinking_effort = 'max';
            try {
                res = await postPrepare();
            } catch (e) {
                if (_isGpt6Model(model)) {
                    throw new Error(TERMINAL + ' ChatGPT prepare retry failed: ' +
                        String(e && e.message || e));
                }
                return null;
            }
        }
        if (res.ok) {
            var j = await res.json().catch(function () { return null; });
            return j && j.conduit_token ? j.conduit_token : null;
        }
        // 404/405 means the surface itself is unavailable; the legacy endpoint is the
        // only route left. Older models may use it. For gpt-6 the legacy endpoint
        // silently downgrades, so treat the failure as terminal instead.
        if (res.status === 404 || res.status === 405) return null;
        if (_isGpt6Model(model)) {
            var detail = await res.text().catch(function () { return ''; });
            throw new Error(TERMINAL + ' ChatGPT prepare failed (' + res.status + '): ' +
                String(detail).substring(0, 200));
        }
        return null;
    }

    // ─── SSE Stream Parser ──────────────────────────

    async function _parseSSEStream(response) {
        var reader = response.body.getReader();
        var decoder = new TextDecoder();
        var fullText = '';
        var streamText = '';
        var buffer = '';
        // Reset per turn. A module-level array would carry the previous turn's image
        // into this one, which reads as a brand-new generation to the caller.
        var _pendingImages = [];
        // The /f/conversation stream marks the final answer with a `final_channel_token`
        // marker, then sends content patches. Reasoning patches (channel analysis) must
        // not be concatenated into the reply, so track both the marker and the last
        // full message's channel.
        var _finalChannelSeen = false;
        var _lastMessageChannel = null;

        // Apply one JSON-patch event from the delta stream. `o` matters: an `append`
        // adds text, a `replace` supplies the new value for the part, and a `remove`
        // must not be rendered as if it were content. Treating every string patch as
        // an append duplicated text on replace and re-added text on remove.
        function _applyPatchEvent(evt) {
            if (!evt || evt.o !== 'patch' || !Array.isArray(evt.v)) return;
            if (!(_finalChannelSeen || _lastMessageChannel === 'final')) return;
            for (var pi = 0; pi < evt.v.length; pi++) {
                var patch = evt.v[pi] || {};
                if (typeof patch.p !== 'string' ||
                    patch.p.indexOf('/message/content/parts/') === -1 ||
                    typeof patch.v !== 'string') continue;
                if (patch.o === 'append' || patch.o === 'add' || !patch.o) {
                    streamText += patch.v;
                } else if (patch.o === 'replace') {
                    streamText = patch.v;
                }
                // 'remove': the part is gone; nothing to add.
            }
        }

        while (true) {
            var chunk = await reader.read();
            if (chunk.done) break;

            buffer += decoder.decode(chunk.value, { stream: true });
            var lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (var i = 0; i < lines.length; i++) {
                var line = lines[i];
                var normalized = String(line || '').trimStart();
                if (!normalized.startsWith('data:')) continue;
                // Accept both "data: {...}" and "data:{...}" forms.
                var data = normalized.slice(5).trimStart();
                if (!data || data === '[DONE]') continue;

                try {
                    var parsed = JSON.parse(data);

                    // Persist conversation context for follow-up messages
                    if (parsed.conversation_id) {
                        _conversationId = parsed.conversation_id;
                    }

                    // Two wire shapes exist:
                    //   old:  {"message": {...}}
                    //   new:  {"v": {"message": {...}}, "c": 1}   (delta_encoding v1)
                    // The new shape was measured on the live /f/conversation endpoint; it
                    // sends full message adds and then JSON-patch events.
                    var _m = parsed && (parsed.message || (parsed.v && parsed.v.message));
                    if (_m) {
                        // BEFORE the role filter, deliberately. An image arrives on a
                        // message whose author.role is 'tool', so anything gated on
                        // 'assistant' never sees it — which is exactly how images were
                        // dropped with no error anywhere.
                        collectImageParts(_m, _pendingImages);

                        // `channel` is the real discriminator, not author.role. It marks
                        // the turn's rendered output whatever produced it — assistant+text
                        // for a text reply, tool+multimodal_text for an image. A
                        // reasoning_recap message is authored by the assistant too but
                        // carries channel null and parts null: an internal stub, never a
                        // reply. The role fallback stays for responses with no channel.
                        var _ctype = _m.content && _m.content.content_type;
                        var _isFinal = _m.channel === 'final' ||
                            (_m.channel == null && _m.author && _m.author.role === 'assistant');
                        var parts = _m.content && _m.content.parts;
                        if (parts && parts.length > 0 && _isFinal && _ctype !== 'multimodal_text') {
                            var _joined = parts.join('');
                            if (_joined) fullText = _joined;
                            if (_m.id) _parentMessageId = _m.id;
                        }
                        if (_m.channel) _lastMessageChannel = _m.channel;
                    }

                    // The marker immediately before the answer patches. Anything before
                    // it is reasoning/internal and must not become the reply.
                    if (parsed.type === 'message_marker' &&
                        parsed.marker === 'final_channel_token') {
                        _finalChannelSeen = true;
                    }

                    // New delta-encoded patch event:
                    //   {"o":"patch","v":[{"p":"/message/content/parts/0",
                    //                       "o":"append","v":"PONG"}]}
                    // The value is under v (not value), and the path is per-patch.
                    _applyPatchEvent(parsed);

                    // Older delta shapes, kept for the legacy endpoint and for providers
                    // that still send them.
                    var delta = '';
                    if (typeof parsed.delta === 'string') delta = parsed.delta;
                    else if (parsed.delta && typeof parsed.delta.text === 'string') delta = parsed.delta.text;
                    else if (typeof parsed.text === 'string') delta = parsed.text;
                    else if (typeof parsed.message_delta === 'string') delta = parsed.message_delta;
                    else if (
                        typeof parsed.value === 'string' &&
                        ((typeof parsed.p === 'string' && parsed.p.indexOf('/message/content/parts/') >= 0) ||
                         (typeof parsed.path === 'string' && parsed.path.indexOf('/message/content/parts/') >= 0))
                    ) delta = parsed.value;
                    else if (
                        Array.isArray(parsed.value) &&
                        ((typeof parsed.p === 'string' && parsed.p.indexOf('/message/content/parts/') >= 0) ||
                         (typeof parsed.path === 'string' && parsed.path.indexOf('/message/content/parts/') >= 0))
                    ) delta = parsed.value.join('');

                    if (delta) streamText += delta;
                } catch(e) {}
            }
        }

        // Handle trailing buffered line if stream ended without newline.
        if (buffer) {
            var trailing = String(buffer || '').trimStart();
            if (trailing.startsWith('data:')) {
                try {
                    var trailingData = trailing.slice(5).trimStart();
                    if (trailingData && trailingData !== '[DONE]') {
                        var trailingParsed = JSON.parse(trailingData);
                        var trailingMessage = trailingParsed &&
                            (trailingParsed.message ||
                                (trailingParsed.v && trailingParsed.v.message));
                        if (trailingMessage) collectImageParts(trailingMessage, _pendingImages);
                        var trailingParts = trailingMessage &&
                            trailingMessage.content && trailingMessage.content.parts;
                        if (trailingParts && trailingParts.length > 0 &&
                            trailingMessage.author && trailingMessage.author.role === 'assistant') {
                            var _trailingJoined = trailingParts.join('');
                            if (_trailingJoined) fullText = _trailingJoined;
                            if (trailingMessage.id) _parentMessageId = trailingMessage.id;
                        }
                        // A stream that ends without a final newline can still carry a
                        // patch or delta in the buffer. Dropping it truncated the answer.
                        _applyPatchEvent(trailingParsed);
                        var trailingDelta = '';
                        if (typeof trailingParsed.delta === 'string') trailingDelta = trailingParsed.delta;
                        else if (trailingParsed.delta && typeof trailingParsed.delta.text === 'string') trailingDelta = trailingParsed.delta.text;
                        else if (typeof trailingParsed.text === 'string') trailingDelta = trailingParsed.text;
                        else if (typeof trailingParsed.message_delta === 'string') trailingDelta = trailingParsed.message_delta;
                        else if (typeof trailingParsed.value === 'string' &&
                            ((typeof trailingParsed.p === 'string' && trailingParsed.p.indexOf('/message/content/parts/') >= 0) ||
                             (typeof trailingParsed.path === 'string' && trailingParsed.path.indexOf('/message/content/parts/') >= 0))) {
                            trailingDelta = trailingParsed.value;
                        }
                        if (trailingDelta) streamText += trailingDelta;
                    }
                } catch (e) {}
            }
        }

        reader.releaseLock();
        // Resolve every pointer to a signed URL now, while the turn is fresh. These URLs
        // expire in UNDER THREE MINUTES (measured: fetched fine immediately, 403 "File
        // stream access denied" after 173s), so they are handed straight to the caller to
        // download rather than stored anywhere.
        // The stream is slower than the generator: an image turn measured 74.7s while
        // the stream read returned at 30.6s with nothing. So when the stream produced no
        // pointer AND no prose, ask the stored conversation instead — it settles on its
        // own and stops early if the turn merely answered in text.
        if (!_pendingImages.length && !fullText && !streamText && _conversationId) {
            try {
                var late = await awaitGeneratedImages(_conversationId, 150000);
                for (var li = 0; li < late.length; li++) _pendingImages.push(late[li]);
                if (late.length) {
                    console.log('[Proxima] ChatGPT: ' + late.length + ' image(s) recovered from the stored conversation');
                }
            } catch (e) { /* no image is the normal case, not an error */ }
        }

        _lastImages = [];
        for (var ii = 0; ii < _pendingImages.length; ii++) {
            var img = _pendingImages[ii];
            try {
                var r = await resolveImageUrl(img.id, _conversationId);
                // Fetch here, immediately, and in this context — the main process
                // cannot retrieve this URL at all (see fetchImageBase64).
                var data = await fetchImageBase64(r.downloadUrl);
                _lastImages.push({
                    id: img.id, fileName: r.fileName,
                    mimeType: img.mimeType, width: img.width, height: img.height,
                    sizeBytes: data.byteLength, genId: img.genId,
                    base64: data.base64
                });
            } catch (e) {
                // Record the failure rather than dropping it: "no image" and "an image
                // we could not resolve" are different facts.
                _lastImages.push({ id: img.id, error: String(e && e.message || e) });
            }
        }
        if (_lastImages.length) {
            console.log('[Proxima] ChatGPT: ' + _lastImages.length + ' generated image(s) resolved');
        }
        // An image turn has NO prose. Measured sequence for a pure generation:
        //   user(text) -> tool(multimodal_text, channel:final) -> assistant(reasoning_recap,
        //   channel:null, parts:null)
        // That recap is a chain-of-thought stub, not a reply — the image IS the whole
        // response. So an empty string here is correct and "No response captured", which
        // is what the caller printed, was technically true and useless. Say what actually
        // happened instead.
        if (!fullText && !streamText && _lastImages.length) {
            var okCount = _lastImages.filter(function (x) { return !x.error; }).length;
            return 'Generated ' + okCount + ' image(s); see the saved paths on this reply.';
        }
        return fullText || streamText;
    }

    // ─── Send Message ───────────────────────────────

    async function send(message, options) {
        options = options || {};

        // Pin the thread before doing any network work. A bad id must fail fast rather
        // than fall through to whichever conversation the tab happens to have open.
        if (options.newChat) newConversation();
        if (options.conversationId) {
            await setConversation(options.conversationId);
        }

        var token = await _getToken();

        // OAI-Device-Id header required for API auth
        var deviceId = '';
        try {
            var cookies = document.cookie.split(';');
            for (var i = 0; i < cookies.length; i++) {
                var c = cookies[i].trim();
                if (c.startsWith('oai-did=')) { deviceId = c.substring(8); break; }
            }
        } catch(e) {}

        var headers = {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + token,
            'Accept': 'text/event-stream',
            'OAI-Language': 'en-US'
        };

        if (deviceId) headers['OAI-Device-Id'] = deviceId;
        if (_accountId) headers['ChatGPT-Account-Id'] = _accountId;

        var _model = options.model || DEFAULT_MODEL;
        var _effort = options.thinkingEffort || DEFAULT_EFFORT;
        if (EFFORTS_SEEN.indexOf(_effort) === -1) {
            console.warn('[Proxima ChatGPT] effort "' + _effort + '" has not been seen on ' +
                'the wire (known: ' + EFFORTS_SEEN.join(', ') + ') — sending it anyway');
        }
        console.log('[Proxima ChatGPT] model ' + _model + ' at thinking_effort ' + _effort);

        // Attachments arrive already uploaded — main-v2 does the three-step dance and
        // hands back descriptors. Captured shape: images make the turn 'multimodal_text'
        // with the pointers FIRST and the text last, and every file also appears in
        // metadata.attachments. A turn with no attachments is unchanged.
        var _atts = (options && options.attachments) || [];
        // Reassigned every turn, including to empty: a stale exclusion list would
        // silently drop a real generated image that happened to reuse an id.
        _turnUploadIds = _atts.map(function (a) { return a.fileId; });
        var _content = { content_type: 'text', parts: [message] };
        var _msgMeta = {};
        if (_atts.length) {
            var _imgs = _atts.filter(function (a) { return a.isImage; });
            if (_imgs.length) {
                var _parts = _imgs.map(function (a) {
                    var p = {
                        content_type: 'image_asset_pointer',
                        asset_pointer: 'sediment://' + a.fileId,
                        size_bytes: a.size
                    };
                    if (a.width && a.height) { p.width = a.width; p.height = a.height; }
                    return p;
                });
                _parts.push(message);
                _content = { content_type: 'multimodal_text', parts: _parts };
            }
            _msgMeta.attachments = _atts.map(function (a) {
                var d = { id: a.fileId, size: a.size, name: a.name,
                    mime_type: a.mime, source: 'local', is_big_paste: false };
                if (a.width && a.height) { d.width = a.width; d.height = a.height; }
                if (a.libraryFileId) d.library_file_id = a.libraryFileId;
                return d;
            });
            console.log('[Proxima ChatGPT] attaching ' + _atts.length + ' file(s)');
        }

        var _parent = _parentMessageId || 'client-created-root';
        var _timezone = (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
        var _msg = {
            id: crypto.randomUUID(),
            author: { metadata: {}, name: null, role: 'user' },
            channel: null,
            content: _content,
            create_time: Date.now() / 1000,
            end_turn: null,
            metadata: _msgMeta,
            recipient: 'all',
            status: 'finished_successfully',
            update_time: null,
            weight: 1
        };

        // The current chat surface. The server serves the gpt-6-* lane only when this
        // goes through /f/conversation with a conduit token; the legacy endpoint accepts
        // a similar body but silently downgrades the model.
        var payload = {
            turn_attribution: { turn_trigger: 'composer' },
            action: 'next',
            history_and_training_disabled: false,
            model: _model,
            parent_message_id: _parent,
            timezone: _timezone,
            timezone_offset_min: new Date().getTimezoneOffset(),
            model_response_contracts: [{ id: 'web.mica.v1' }],
            is_do_not_remember: false,
            client_contextual_info: {
                app_name: 'chatgpt.com',
                app_surface: 'codex_browser',
                supported_beacon_actions: ['open_plan_pricing'],
                has_web_push_capabilities: false,
                web_push_notification_permission: 'default'
            },
            local_function_names: ['local.continue_in_work'],
            messages: [_msg],
            supported_encodings: ['v1'],
            genui_state_snapshots: [],
            client_prepare_state: 'sent'
        };
        if (_effort) payload.thinking_effort = _effort;
        if (_conversationId) payload.conversation_id = _conversationId;

        // The legacy endpoint does not understand the prepare/conduit fields. Keep the
        // old body as the fallback for accounts or deployments that reject the new one.
        var legacyPayload = {
            action: 'next',
            messages: [_msg],
            model: _model,
            parent_message_id: _parentMessageId || crypto.randomUUID(),
            timezone_offset_min: new Date().getTimezoneOffset(),
            history_and_training_disabled: false,
            conversation_mode: { kind: 'primary_assistant' },
            force_paragen: false,
            force_nulligen: false,
            force_rate_limit: false,
            websocket_request_id: crypto.randomUUID()
        };
        if (_effort) legacyPayload.thinking_effort = _effort;
        if (_conversationId) {
            legacyPayload.conversation_id = _conversationId;
            console.log('[Proxima ChatGPT] Continuing conversation:', _conversationId);
        } else {
            console.log('[Proxima ChatGPT] Starting new conversation');
        }

        var powData = await _getRequirementsAndPOW(token);
        if (powData.requirementsToken) headers['Openai-Sentinel-Chat-Requirements-Token'] = powData.requirementsToken;
        if (powData.proofToken) headers['Openai-Sentinel-Proof-Token'] = powData.proofToken;

        var conduitToken = await _prepareConversation(
            token, _model, _effort, _conversationId, _parent
        );
        var useNewEndpoint = !!conduitToken;
        if (!useNewEndpoint && _isGpt6Model(_model)) {
            // Deliberately surface this as a model-unavailable error: the supervisor's
            // configured chain can then choose a model the legacy lane can actually
            // serve, instead of silently answering as gpt-5.6 while claiming gpt-6.
            throw new Error('ChatGPT model ' + _model + ' is not available on this ' +
                'account: /f/conversation is unavailable and the legacy endpoint ' +
                'silently downgrades gpt-6 models. Refusing to send.');
        }
        if (conduitToken) headers['x-conduit-token'] = conduitToken;
        console.log('[Proxima ChatGPT] endpoint ' +
            (useNewEndpoint ? '/backend-api/f/conversation' : '/backend-api/conversation (legacy)') +
            ' | parent ' + _parent);

        var endpoint = useNewEndpoint ? '/backend-api/f/conversation' : '/backend-api/conversation';
        var body = useNewEndpoint ? payload : legacyPayload;

        async function post(signal) {
            return await fetch(endpoint, {
                method: 'POST',
                credentials: 'include',
                headers: headers,
                body: JSON.stringify(body),
                signal: signal
            });
        }

        async function refreshSession() {
            token = await _getToken();
            headers['Authorization'] = 'Bearer ' + token;
            var freshPow = await _getRequirementsAndPOW(token);
            if (freshPow.requirementsToken) headers['Openai-Sentinel-Chat-Requirements-Token'] = freshPow.requirementsToken;
            if (freshPow.proofToken) headers['Openai-Sentinel-Proof-Token'] = freshPow.proofToken;
            var freshConduit = await _prepareConversation(
                token, _model, _effort, _conversationId, _parent
            );
            if (freshConduit) {
                headers['x-conduit-token'] = freshConduit;
                useNewEndpoint = true;
            }
        }

        var controller = new AbortController();
        var timeoutId = setTimeout(function() { controller.abort(); }, TIMEOUT);
        var res = await post(controller.signal);

        // Token expired — refresh and retry once. The conduit and sentinel tokens are
        // minted from the same session, so they are refreshed together.
        if (res.status === 401) {
            clearTimeout(timeoutId);
            await refreshSession();
            endpoint = useNewEndpoint ? '/backend-api/f/conversation' : '/backend-api/conversation';
            body = useNewEndpoint ? payload : legacyPayload;
            controller = new AbortController();
            timeoutId = setTimeout(function() { controller.abort(); }, TIMEOUT);
            res = await post(controller.signal);
        }

        // A deployment or account that has not enabled /f/conversation still has the
        // legacy endpoint. Fall back once with the legacy body rather than failing the
        // turn. The model may downgrade on this path; the log says so.
        if (useNewEndpoint && (res.status === 404 || res.status === 405)) {
            clearTimeout(timeoutId);
            console.warn('[Proxima ChatGPT] /f/conversation unavailable; falling back to ' +
                '/conversation (gpt-6 models may downgrade on this path)');
            endpoint = '/backend-api/conversation';
            body = legacyPayload;
            useNewEndpoint = false;
            controller = new AbortController();
            timeoutId = setTimeout(function() { controller.abort(); }, TIMEOUT);
            res = await post(controller.signal);
        }

        if (!res.ok) {
            clearTimeout(timeoutId);
            var err = await res.text().catch(function() { return ''; });
            throw new Error('ChatGPT API error (' + res.status + '): ' + err.substring(0, 300));
        }

        // ChatGPT sometimes returns JSON instead of SSE (WebSocket redirect)
        var resContentType = res.headers.get('content-type') || '';
        if (resContentType.startsWith('application/json')) {
            clearTimeout(timeoutId);
            throw new Error('WebSocket mode not supported');
        }

        var headerConv = res.headers.get('x-conversation-id') ||
            res.headers.get('x-conversationid');
        if (headerConv) _conversationId = headerConv;

        var result = await _parseSSEStream(res);
        clearTimeout(timeoutId);
        // Some streams omit conversation_id; the page URL is authoritative then.
        if (!_conversationId) _conversationId = _conversationIdFromUrl();
        return result;
    }


    function newConversation() {
        _conversationId = null;
        _parentMessageId = null;
        console.log('[Proxima ChatGPT] Conversation reset');
    }

    window.__proximaChatGPT = {
        send: send, newConversation: newConversation,
        setConversation: setConversation,
        conversationInfo: conversationInfo,
        createUpload: createUpload, finalizeUpload: finalizeUpload,
        uploadedFileInfo: uploadedFileInfo,
        // Read by the main process right after a send, because the signed URLs inside
        // expire in under three minutes.
        lastImages: function () { return _lastImages; },
        conversationId: function () { return _conversationId; },
        getConversation: function () { return _conversationId; }
    };
    console.log('[Proxima] ChatGPT engine loaded');
    // Pre-warm auth token and page scripts to speed up first request
    _getToken().catch(function(){});
    _getScriptsAndDpl().catch(function(){});
})();
