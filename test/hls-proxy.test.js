import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ENTRY_NAME,
  isEntrySuffix,
  isPlaylistPath,
  resolveUpstreamUrl,
  rewritePlaylist,
  safeMediaContentType,
  toProxyUri,
} from '../src/hls-proxy.js';

const STREAM = {
  streamId: 'track-1',
  streamBase: 'http://10.0.0.5:8080/hls/track1/',
  resolveBase: 'http://10.0.0.5:8080/hls/track1/index.m3u8',
};

test('isPlaylistPath recognizes playlists but not segments', () => {
  assert.ok(isPlaylistPath('index.m3u8'));
  assert.ok(isPlaylistPath('sub/720p.m3u8?token=abc'));
  assert.ok(isPlaylistPath(ENTRY_NAME));
  assert.ok(!isPlaylistPath('segment-12.ts'));
  assert.ok(!isPlaylistPath('init.mp4'));
});

test('toProxyUri keeps in-base references relative', () => {
  assert.equal(toProxyUri('segment-1.ts', STREAM), '/hls/track-1/segment-1.ts');
  assert.equal(toProxyUri('720p/index.m3u8', STREAM), '/hls/track-1/720p/index.m3u8');
});

test('toProxyUri handles absolute in-base URLs', () => {
  assert.equal(
    toProxyUri('http://10.0.0.5:8080/hls/track1/seg-9.ts', STREAM),
    '/hls/track-1/seg-9.ts',
  );
});

test('toProxyUri preserves query strings', () => {
  assert.equal(
    toProxyUri('seg-9.ts?token=abc123', STREAM),
    '/hls/track-1/seg-9.ts?token=abc123',
  );
});

test('toProxyUri encodes out-of-base references instead of dropping them', () => {
  const result = toProxyUri('/other/keys/key.bin', STREAM);
  assert.match(result, /^\/hls\/track-1\/_abs\//);

  const [encoded, signature] = result.split('/_abs/')[1].split('.');
  assert.equal(
    Buffer.from(encoded, 'base64url').toString('utf8'),
    'http://10.0.0.5:8080/other/keys/key.bin',
  );
  assert.ok(signature && signature.length > 0, 'reference must carry a signature');
});

test('toProxyUri signs deterministically so segments stay cacheable', () => {
  assert.equal(
    toProxyUri('/other/keys/key.bin', STREAM),
    toProxyUri('/other/keys/key.bin', STREAM),
  );
});

test('toProxyUri resolves relative to the playlist being rewritten, not the stream root', () => {
  const nested = {
    ...STREAM,
    resolveBase: 'http://10.0.0.5:8080/hls/track1/720p/index.m3u8',
  };
  assert.equal(toProxyUri('seg-3.ts', nested), '/hls/track-1/720p/seg-3.ts');
});

test('rewritePlaylist rewrites segment lines and leaves other tags alone', () => {
  const body = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:4',
    '#EXTINF:4.000,',
    'seg-1.ts',
    '#EXTINF:4.000,',
    'http://10.0.0.5:8080/hls/track1/seg-2.ts',
  ].join('\n');

  assert.equal(
    rewritePlaylist(body, STREAM),
    [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:4.000,',
      '/hls/track-1/seg-1.ts',
      '#EXTINF:4.000,',
      '/hls/track-1/seg-2.ts',
    ].join('\n'),
  );
});

test('rewritePlaylist rewrites every URI-carrying tag', () => {
  const body = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/k1.bin",IV=0x0',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",URI="audio/en.m3u8"',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100,URI="iframe.m3u8"',
    '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part-9.mp4"',
  ].join('\n');

  const out = rewritePlaylist(body, STREAM);
  assert.match(out, /URI="\/hls\/track-1\/keys\/k1\.bin",IV=0x0/);
  assert.match(out, /#EXT-X-MAP:URI="\/hls\/track-1\/init\.mp4"/);
  assert.match(out, /NAME="English",URI="\/hls\/track-1\/audio\/en\.m3u8"/);
  assert.match(out, /BANDWIDTH=100,URI="\/hls\/track-1\/iframe\.m3u8"/);
  assert.match(out, /TYPE=PART,URI="\/hls\/track-1\/part-9\.mp4"/);
});

test('rewritePlaylist rewrites master playlist variants', () => {
  const body = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
    '720p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
    '360p/index.m3u8',
  ].join('\n');

  const out = rewritePlaylist(body, STREAM).split('\n');
  assert.equal(out[2], '/hls/track-1/720p/index.m3u8');
  assert.equal(out[4], '/hls/track-1/360p/index.m3u8');
});

test('rewritePlaylist reports cross-host references', () => {
  const seen = [];
  rewritePlaylist('#EXTM3U\nhttp://cdn.example.net/a/seg.ts', {
    ...STREAM,
    onExternal: (url) => seen.push(url),
  });
  assert.deepEqual(seen, ['http://cdn.example.net/a/seg.ts']);
});

test('rewritePlaylist leaves blank lines and comments untouched', () => {
  const body = '#EXTM3U\n\n# a plain comment\n#EXT-X-ENDLIST';
  assert.equal(rewritePlaylist(body, STREAM), body);
});

const UPSTREAM = {
  streamUrl: 'http://10.0.0.5:8080/hls/track1/index.m3u8',
  streamBase: 'http://10.0.0.5:8080/hls/track1/',
};

test('resolveUpstreamUrl maps the entry alias to the configured playlist', () => {
  assert.equal(
    resolveUpstreamUrl(ENTRY_NAME, UPSTREAM).toString(),
    'http://10.0.0.5:8080/hls/track1/index.m3u8',
  );
  assert.equal(
    resolveUpstreamUrl('', UPSTREAM).toString(),
    'http://10.0.0.5:8080/hls/track1/index.m3u8',
  );
});

test('resolveUpstreamUrl resolves normal segment paths', () => {
  assert.equal(
    resolveUpstreamUrl('720p/seg-4.ts', UPSTREAM).toString(),
    'http://10.0.0.5:8080/hls/track1/720p/seg-4.ts',
  );
});

/** The `_abs/...` suffix toProxyUri would emit for an out-of-base URL. */
function absSuffix(url) {
  return toProxyUri(url, STREAM).split('/hls/track-1/')[1];
}

test('resolveUpstreamUrl decodes _abs references on the upstream origin', () => {
  assert.equal(
    resolveUpstreamUrl(absSuffix('http://10.0.0.5:8080/other/key.bin'), UPSTREAM)
      .toString(),
    'http://10.0.0.5:8080/other/key.bin',
  );
});

test('resolveUpstreamUrl refuses _abs references to other hosts (SSRF guard)', () => {
  const encoded = Buffer.from('http://169.254.169.254/latest/meta-data', 'utf8')
    .toString('base64url');
  assert.throws(
    () => resolveUpstreamUrl(`_abs/${encoded}`, UPSTREAM),
    /unsigned or tampered/,
  );
});

test('resolveUpstreamUrl refuses an unsigned _abs reference', () => {
  // The URL is on the upstream origin and decodes fine — it just isn't one we
  // emitted. Without this, _abs/ fetches any path on the media server.
  const encoded = Buffer.from('http://10.0.0.5:8080/internal/secrets', 'utf8')
    .toString('base64url');
  assert.throws(
    () => resolveUpstreamUrl(`_abs/${encoded}`, UPSTREAM),
    /unsigned or tampered/,
  );
});

test('resolveUpstreamUrl refuses an _abs reference whose payload was swapped', () => {
  const signature = absSuffix('http://10.0.0.5:8080/other/key.bin').split('.')[1];
  const swapped = Buffer.from('http://10.0.0.5:8080/internal/secrets', 'utf8')
    .toString('base64url');
  assert.throws(
    () => resolveUpstreamUrl(`_abs/${swapped}.${signature}`, UPSTREAM),
    /unsigned or tampered/,
  );
});

test('resolveUpstreamUrl refuses path traversal out of the stream base', () => {
  assert.throws(
    () => resolveUpstreamUrl('../../admin/config', UPSTREAM),
    /outside stream base path/,
  );
});

test('resolveUpstreamUrl refuses a malformed _abs payload', () => {
  const encoded = Buffer.from('not-a-url', 'utf8').toString('base64url');
  const signed = absSuffix('http://10.0.0.5:8080/x').split('.')[0];
  assert.throws(() => resolveUpstreamUrl(`_abs/${encoded}`, UPSTREAM), /unsigned/);
  assert.throws(() => resolveUpstreamUrl(`_abs/${signed}`, UPSTREAM), /unsigned/);
});

test('a signed _abs playlist reference is still classified as a playlist', () => {
  // Read off the request path the .m3u8 is invisible, which is what let these
  // bypass the capacity gate and the rewrite. The decoded target shows it.
  const suffix = absSuffix('http://10.0.0.5:8080/other/720p/index.m3u8');
  assert.ok(!isPlaylistPath(suffix), 'base64 hides the extension, as expected');

  const target = resolveUpstreamUrl(suffix, UPSTREAM);
  assert.ok(isPlaylistPath(target.pathname));
});

test('isEntrySuffix covers the alias and the bare stream root', () => {
  assert.ok(isEntrySuffix(''));
  assert.ok(isEntrySuffix(ENTRY_NAME));
  assert.ok(!isEntrySuffix('seg-1.ts'));
});

test('safeMediaContentType passes media through and neuters everything else', () => {
  assert.equal(safeMediaContentType('video/mp2t'), 'video/mp2t');
  assert.equal(safeMediaContentType('VIDEO/MP4; codecs=avc1'), 'VIDEO/MP4; codecs=avc1');
  assert.equal(safeMediaContentType('text/vtt'), 'text/vtt');
  // The ones that would run as us if a browser were pointed at them.
  assert.equal(safeMediaContentType('text/html'), 'application/octet-stream');
  assert.equal(safeMediaContentType('image/svg+xml'), 'application/octet-stream');
  assert.equal(safeMediaContentType('application/xhtml+xml'), 'application/octet-stream');
  assert.equal(safeMediaContentType(undefined), 'application/octet-stream');
});
